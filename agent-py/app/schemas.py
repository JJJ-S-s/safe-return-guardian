from datetime import datetime
from enum import Enum

from pydantic import BaseModel


class RiskLevel(str, Enum):
    NONE = "无风险"
    LOW = "低风险"
    MEDIUM = "中风险"
    HIGH = "高风险"


class ConsentScope(BaseModel):
    guardian_signed: bool = False
    guardian_signed_at: datetime | None = None
    elder_signed: bool = False
    elder_signed_at: datetime | None = None
    scope_description: str = "位置安全研判、应急资源检索、寻人材料生成"
    revoked: bool = False
    revoked_at: datetime | None = None


class EmergencyContact(BaseModel):
    name: str
    relation: str
    phone: str


class ElderProfile(BaseModel):
    id: str
    name: str
    age: int
    gender: str
    diagnosis: str
    appearance: str
    home_address: str
    home_location: list[float]
    daily_habits: str
    medical_notes: str
    emergency_contacts: list[EmergencyContact]
    geofence_center: list[float]
    geofence_radius_m: float
    consent: ConsentScope
    # 监护对象类型：elder 老人（默认）/ child 儿童（授权规则见 consent 服务）
    person_type: str = "elder"
    # 儿童登记时的监护人联系电话（《个保法》未成年人须监护人同意）
    guardian_phone: str = ""
    # 是否为监护人通过「人员信息登记」窗口自定义登记（内存态，演示用）
    custom: bool = False


class TrackPoint(BaseModel):
    ts: datetime
    lng: float
    lat: float
    place: str
    source: str = "定位手表"


class RiskSignal(BaseModel):
    rule: str
    level: RiskLevel
    detail: str


class RiskAssessment(BaseModel):
    level: RiskLevel
    signals: list[RiskSignal]
    summary: str = ""
    latest_place: str = ""
    distance_from_home_m: float = 0.0
    stationary_min: int = 0
    assessed_at: datetime
    source: str = "rule-engine"


class EmergencyResource(BaseModel):
    name: str
    category: str
    address: str
    phone: str
    distance_m: float
    location: list[float]
    note: str = ""


class AuditLogEntry(BaseModel):
    ts: datetime
    elder_id: str
    action: str
    actor: str
    detail: str
    consent_ok: bool


class NoticeMaterial(BaseModel):
    title: str
    body: str
    generated_at: datetime
    key_facts: dict[str, str] = {}
    # 监护人是否对 AI 生成稿做过人工修正（反幻觉补救通道）
    edited: bool = False
    edited_at: datetime | None = None
