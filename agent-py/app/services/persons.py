"""人员信息登记服务（老人 / 儿童，内存实现，演示用）。

风险把控设计：
- 登记 ≠ 授权：新登记对象 consent 初始全部未签署，授权网关将拒绝处理其位置数据；
- 未成年人（儿童）：按《个人信息保护法》须监护人代为填写并同意，授权规则由 consent 服务单独处理；
- 数据仅存于服务内存（演示），不做持久化。
"""

import re
import time

from pydantic import BaseModel, Field

from app.schemas import ConsentScope, ElderProfile, EmergencyContact
from app.services import consent as consent_svc
from app.services.mock_data import LOST_DESTINATION, MOCK_ELDER_MAP, PLACE_TABLE

CUSTOM_ELDER_MAP: dict[str, ElderProfile] = {}


class PersonInput(BaseModel):
    person_type: str = "elder"
    name: str
    age: float = Field(gt=0, lt=120)
    gender: str
    diagnosis: str = ""
    appearance: str = ""
    home_address: str = ""
    home_location: list[float]
    daily_habits: str = ""
    medical_notes: str = ""
    contact_name: str = ""
    contact_relation: str = ""
    contact_phone: str
    guardian_phone: str = ""
    # 客户端可携带幂等 id 重建档案（服务重启后前端自愈时保持同一 id，会话与审计键不变）
    id: str = ""


def register_custom_places(elder_id: str, home: list[float]) -> None:
    """为登记对象生成演示用地点表：家 + 两个就近预设活动点 + 走失演练终点，
    使轨迹模拟、手动指定位置、电子围栏等既有能力同样可用。"""
    d = 0.004  # 约 400 米偏移，仅用于演示轨迹
    PLACE_TABLE[elder_id] = {
        "家": list(home),
        "附近公园（登记预设）": [home[0] - d, home[1] + d / 2],
        "常去市场（登记预设）": [home[0] + d, home[1] - d / 2],
    }
    LOST_DESTINATION[elder_id] = ("陌生街区（走失演练）", [home[0] - d * 1.5, home[1] + d * 1.5])


def register_person(data: PersonInput) -> ElderProfile:
    is_child = data.person_type == "child"
    name = data.name.strip()[:20]
    if not name:
        raise ValueError("姓名不能为空")
    if is_child and not data.guardian_phone.strip():
        raise ValueError("未成年人登记须填写监护人联系电话（《个人信息保护法》要求监护人同意）")
    home = data.home_location
    if len(home) != 2 or not all(isinstance(x, (int, float)) for x in home):
        raise ValueError("请在地图上点选家庭住址位置")

    elder_id = data.id if re.fullmatch(r"p[a-z0-9]{3,16}", data.id) else f"p{int(time.time() * 1000):x}"
    elder = ElderProfile(
        id=elder_id,
        name=name,
        age=int(data.age),
        gender=data.gender,
        diagnosis=(data.diagnosis.strip()[:120] or ("自闭症谱系 / 发育障碍等情况（可补充）" if is_child else "认知障碍等情况（可补充）")),
        appearance=data.appearance.strip()[:150] or "（未填写，请在寻人材料中补充体貌特征）",
        home_address=data.home_address.strip()[:80] or "（未填写详细住址）",
        home_location=[float(home[0]), float(home[1])],
        daily_habits=data.daily_habits.strip()[:150] or "（未填写日常活动习惯）",
        medical_notes=data.medical_notes.strip()[:150] or "（未填写健康与用药信息）",
        emergency_contacts=[EmergencyContact(
            name=data.contact_name.strip()[:20] or name,
            relation=data.contact_relation.strip()[:20] or ("监护人" if is_child else "家属"),
            phone=data.contact_phone.strip()[:20],
        )],
        geofence_center=[float(home[0]), float(home[1])],
        geofence_radius_m=500.0,
        consent=ConsentScope(),  # 全部未签署：登记不等于授权
        person_type="child" if is_child else "elder",
        guardian_phone=data.guardian_phone.strip()[:20],
        custom=True,
    )
    CUSTOM_ELDER_MAP[elder_id] = elder
    register_custom_places(elder_id, elder.home_location)
    consent_svc.log_action(
        elder_id, "人员信息登记", "监护人",
        f"登记{'儿童' if is_child else '老人'}「{name}」（{int(data.age)}岁）｜登记不等于授权：完成知情授权前系统拒绝处理该对象位置数据",
        consent_ok=False,
    )
    return elder


def find_elder(elder_id: str) -> ElderProfile | None:
    return MOCK_ELDER_MAP.get(elder_id) or CUSTOM_ELDER_MAP.get(elder_id)


def list_elders() -> list[ElderProfile]:
    return list(MOCK_ELDER_MAP.values()) + list(CUSTOM_ELDER_MAP.values())
