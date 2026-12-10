from datetime import datetime, timezone
from uuid import uuid4

from ortools.sat.python import cp_model

DAYS = range(1, 6)
PERIODS = range(1, 8)
SLOTS = {f"{d}-{p}" for d in DAYS for p in PERIODS}


def read_constraints(teachers, classes, assignments, settings):
    if not isinstance(teachers, dict) or not isinstance(classes, list) or not classes:
        raise ValueError("請提供教師名冊及班級清單。")
    if (any(not isinstance(c, str) or not c.strip() for c in classes)
            or len(set(classes)) != len(classes)):
        raise ValueError("班級代碼空白、格式不符或重複。")
    if any(not isinstance(info, dict) or not isinstance(info.get("name", t), str)
           or not info.get("name", t).strip()
           for t, info in teachers.items()):
        raise ValueError("教師名冊格式錯誤。")
    if not isinstance(assignments, list) or not assignments:
        raise ValueError("請提供配課清單。")

    totals = {}
    for index, assignment in enumerate(assignments, 1):
        if not isinstance(assignment, dict):
            raise ValueError(f"配課第 {index} 項格式不符。")
        teacher = assignment.get("teacher")
        if not isinstance(teacher, str) or teacher not in teachers:
            raise ValueError(f"配課第 {index} 項的教師 {teacher} 不在名冊。")
        if assignment.get("class_id") not in classes:
            raise ValueError(f"配課第 {index} 項的班級不在班級清單。")
        subject, periods = assignment.get("subject"), assignment.get("periods")
        if (not isinstance(subject, str) or not subject.strip()
                or type(periods) is not int or not 1 <= periods <= len(SLOTS)):
            raise ValueError(f"配課第 {index} 項須提供科目及 1 至 35 的整數節數。")
        totals[teacher] = totals.get(teacher, 0) + periods

    if (not isinstance(settings, dict) or settings.get("schema_version") != 1
            or not isinstance(settings.get("constraints"), list)
            or any(not isinstance(settings.get(key), str) or not settings[key].strip()
                   for key in ("semester", "settings_id"))):
        raise ValueError("設定檔格式錯誤，請重新由網頁匯出。")

    allowed = {teacher: SLOTS.copy() for teacher in totals}
    seen = set()
    for row in settings["constraints"]:
        if not isinstance(row, dict):
            raise ValueError("教師限制項目格式錯誤。")
        teacher, mode, slots = (row.get(key) for key in ("teacher", "mode", "slots"))
        if not isinstance(teacher, str) or teacher not in totals:
            raise ValueError(f"限制中的教師 {teacher} 未對應到任何配課。")
        if (mode not in ("blocked", "only") or not isinstance(slots, list) or not slots
                or any(not isinstance(slot, str) or slot not in SLOTS for slot in slots)):
            raise ValueError(f"教師 {teacher} 的限制類型或節次不正確。")
        if (teacher, mode) in seen:
            raise ValueError(f"教師 {teacher} 的同類限制重複，請合併成一筆。")
        seen.add((teacher, mode))
        if mode == "only":
            allowed[teacher].intersection_update(slots)
        else:
            allowed[teacher].difference_update(slots)
    for teacher, needed in totals.items():
        capacity = len(allowed[teacher])
        if needed > capacity:
            name = teachers[teacher].get("name", teacher)
            raise ValueError(f"教師 {name}（{teacher}）需排 {needed} 節，可授課時段只有 {capacity} 節。")
    return allowed


def solve_tyc_schedule(config_data, settings=None):
    """以配課資料和教師可授課限制求解週課表。"""
    if not isinstance(config_data, dict):
        return {"status": "invalid", "message": "配課資料必須是 JSON 物件。"}
    CLASSES = config_data.get("classes", [f"{g}0{b}" for g in (7, 8, 9) for b in range(1, 9)])
    TEACHERS = config_data.get("teachers", {})
    ASSIGNMENTS = config_data.get("assignments", [])
    SYNC_GROUPS = config_data.get("sync_groups", [])
    WED_GROUPS = config_data.get("wed_groups", [])
    homerooms = config_data.get("homerooms", {})
    if settings is None:
        settings = {"schema_version": 1, "semester": config_data.get("semester", "未指定學期"),
                    "settings_id": str(uuid4()), "constraints": []}
    try:
        allowed = read_constraints(TEACHERS, CLASSES, ASSIGNMENTS, settings)
        if not isinstance(homerooms, dict) or any(not isinstance(name, str) for name in homerooms.values()):
            raise ValueError("導師資料格式錯誤。")
        for groups in (SYNC_GROUPS, WED_GROUPS):
            if not isinstance(groups, list) or any(
                not isinstance(group, dict) or not isinstance(group.get("subject"), str)
                or not isinstance(group.get("classes"), list)
                or any(c not in CLASSES for c in group["classes"])
                for group in groups
            ):
                raise ValueError("資源班同步或週三本土語群組資料格式錯誤。")
    except ValueError as exc:
        return {"status": "invalid", "message": str(exc)}
    model = cp_model.CpModel()

    # 建立決策變數 x[assignment_idx, day, period]
    x = {}
    for a_idx, a in enumerate(ASSIGNMENTS):
        for d in DAYS:
            for p in PERIODS:
                x[a_idx, d, p] = model.NewBoolVar(f"x_{a_idx}_{d}_{p}")
                if f"{d}-{p}" not in allowed[a["teacher"]]:
                    model.Add(x[a_idx, d, p] == 0)
                
    # 限制條件 1：每堂配課每週節數必須排滿
    for a_idx, a in enumerate(ASSIGNMENTS):
        model.Add(sum(x[a_idx, d, p] for d in DAYS for p in PERIODS) == a["periods"])
        
    # 限制條件 2：同一班級在同一時段至多一堂課 (普通班互斥)
    for c in CLASSES:
        for d in DAYS:
            for p in PERIODS:
                c_assigns = [a_idx for a_idx, a in enumerate(ASSIGNMENTS) if a["class_id"] == c]
                if c_assigns:
                    model.Add(sum(x[a_idx, d, p] for a_idx in c_assigns) <= 1)
                    
    # 限制條件 3：同一教師在同一時段至多一堂課
    for t_name in TEACHERS:
        for d in DAYS:
            for p in PERIODS:
                t_assigns = [a_idx for a_idx, a in enumerate(ASSIGNMENTS) if a["teacher"] == t_name]
                if t_assigns:
                    model.Add(sum(x[a_idx, d, p] for a_idx in t_assigns) <= 1)

    sync_assignments = []
    wednesday_assignments = set()

    # 限制條件 4：特教資源班 2~3 班同調抽離 (核心關鍵)
    # 例如 701 與 702 的數學必須在同一節
    for group in SYNC_GROUPS:
        # group = {"subject": "數學", "classes": ["701", "702"]}
        subj = group["subject"]
        cls_list = group["classes"]
        target_assigns = [a_idx for a_idx, a in enumerate(ASSIGNMENTS) if a["subject"] == subj and a["class_id"] in cls_list]
        if len(target_assigns) >= 2:
            sync_assignments.append(target_assigns)
            first = target_assigns[0]
            for other in target_assigns[1:]:
                for d in DAYS:
                    for p in PERIODS:
                        # 強制時段二進制變數相等
                        model.Add(x[first, d, p] == x[other, d, p])

    # 限制條件 5：週三本土語局部跑班 (強制排在週三 d=3)
    for w_group in WED_GROUPS:
        subj = w_group["subject"]
        cls_list = w_group["classes"]
        w_assigns = [a_idx for a_idx, a in enumerate(ASSIGNMENTS) if a["subject"] == subj and a["class_id"] in cls_list]
        wednesday_assignments.update(w_assigns)
        for a_idx in w_assigns:
            # 只能落在 d=3
            model.Add(sum(x[a_idx, 3, p] for p in PERIODS) == 1)
            # 其他天禁止
            model.Add(sum(x[a_idx, d, p] for d in [1, 2, 4, 5] for p in PERIODS) == 0)

    # 軟約束 6：體育課避開第 5 節 (夏日高溫防呆懲罰)
    penalties = []
    for a_idx, a in enumerate(ASSIGNMENTS):
        if "體育" in a["subject"]:
            for d in DAYS:
                penalties.append(x[a_idx, d, 5] * 100) # 懲罰權重 100

    # 軟約束 7：主科盡量排在上午 (1~4 節)
    for a_idx, a in enumerate(ASSIGNMENTS):
        if a["subject"] in ["國文", "數學", "英語", "理化", "生物"]:
            for d in DAYS:
                for p in [5, 6, 7]: # 下午節次給予輕微懲罰
                    penalties.append(x[a_idx, d, p] * 5)

    if penalties:
        model.Minimize(sum(penalties))

    # 求解
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = 60.0 # 60秒超時限制
    solver.parameters.num_workers = 8
    
    print("啟動 Google OR-Tools CP-SAT 求解器。")
    status = solver.Solve(model)
    
    if status in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        print(f"成功找到排課可行解！(狀態: {'最佳解' if status == cp_model.OPTIMAL else '可行解'})")
        result = {}
        for c in CLASSES:
            homeroom = homerooms.get(c, TEACHERS.get(c, {}).get("homeroom", ""))
            result[c] = {"title": f"{c} 班級課表", "homeroom": homeroom, "grid": {}}
            
        for a_idx, a in enumerate(ASSIGNMENTS):
            for d in DAYS:
                for p in PERIODS:
                    if solver.Value(x[a_idx, d, p]) == 1:
                        c_id = a["class_id"]
                        tag = ""
                        if any(a["subject"] == g["subject"] and c_id in g["classes"] for g in SYNC_GROUPS):
                            tag = "🔗 資源班抽離"
                        elif a["subject"] == "本土語":
                            tag = "閩/客二選一"
                            
                        result[c_id]["grid"][f"{d}-{p}"] = {
                            "course": a["subject"],
                            "teacher": TEACHERS[a["teacher"]].get("name", a["teacher"]),
                            "teacher_id": a["teacher"],
                            "assignment_id": a_idx,
                            "tag": tag
                        }
        return {
            "status": "success",
            "schema_version": 1,
            "semester": settings["semester"],
            "settings_id": settings["settings_id"],
            "result_id": str(uuid4()),
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "data": result,
            "swap_rules": {
                "allowed_slots": {teacher: sorted(slots) for teacher, slots in allowed.items()},
                "sync_assignments": sync_assignments,
                "wednesday_assignments": sorted(wednesday_assignments),
            },
        }
    if status == cp_model.INFEASIBLE:
        return {"status": "infeasible", "message": "配課與硬限制無法同時滿足，請檢查班級、教師及同步課節。"}
    if status == cp_model.MODEL_INVALID:
        return {"status": "invalid", "message": "排課模型無效，請檢查配課及群組設定。"}
    return {"status": "timeout", "message": "求解時限內未找到解，尚無法判定是否有可行課表。"}
