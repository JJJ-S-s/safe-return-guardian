"""知情授权校验与访问审计日志（内存实现，演示用）。

核心原则：未取得"监护人+老人本人"双重知情授权时，拒绝处理位置数据。

无状态授权凭据（演示版）：签署时签发 HMAC-SHA256 授权凭据，监护人浏览器持有并
随请求携带；服务端逐请求验签放行并同步内存状态。解决多实例/重启场景下"签署后
仍提示未签署"的实例间状态不一致问题。撤回即删除本机凭据（监护人本端即时生效）。
签名密钥为内置常量，生产部署应改为平台 Secret / 环境变量注入。
"""

import base64
import hashlib
import hmac as hmac_lib
import json as json_lib
from datetime import datetime, timedelta, timezone

from app.schemas import AuditLogEntry, ElderProfile

_audit_logs: list[AuditLogEntry] = []

CONSENT_SECRET = "rgx-demo-consent-secret-v1"


def _is_child(elder: ElderProfile) -> bool:
    return getattr(elder, "person_type", "elder") == "child"


def consent_granted(elder: ElderProfile) -> bool:
    c = elder.consent
    # 儿童（未成年人）：按《个人信息保护法》由监护人单独行使知情同意，无需"本人签署"
    if _is_child(elder):
        return (not c.revoked) and c.guardian_signed
    return (not c.revoked) and c.guardian_signed and c.elder_signed


def consent_block_reason(elder: ElderProfile) -> str:
    c = elder.consent
    if c.revoked:
        return "监护人或老人本人已撤回授权，系统已停止处理该老人的位置数据。"
    if not c.guardian_signed:
        if _is_child(elder):
            return "尚未取得监护人知情授权（未成年人由监护人代为行使知情同意，并代为填写信息）。"
        return "尚未取得监护人知情授权。"
    if (not _is_child(elder)) and (not c.elder_signed):
        return "尚未取得老人本人知情授权。"
    return ""


def log_action(elder_id: str, action: str, actor: str, detail: str, consent_ok: bool) -> None:
    _audit_logs.append(
        AuditLogEntry(
            ts=datetime.now(), elder_id=elder_id, action=action,
            actor=actor, detail=detail, consent_ok=consent_ok,
        )
    )


def list_logs(elder_id: str | None = None) -> list[AuditLogEntry]:
    if elder_id:
        return [x for x in _audit_logs if x.elder_id == elder_id]
    return list(_audit_logs)


def set_consent(elder: ElderProfile, granted: bool) -> ElderProfile:
    c = elder.consent
    is_child = _is_child(elder)
    if granted:
        c.revoked = False
        c.revoked_at = None
        if not c.guardian_signed:
            c.guardian_signed = True
            c.guardian_signed_at = datetime.now()
        if (not is_child) and (not c.elder_signed):
            c.elder_signed = True
            c.elder_signed_at = datetime.now()
    else:
        c.revoked = True
        c.revoked_at = datetime.now()
    granted_text = "恢复监护人知情授权（未成年人由监护人代为同意）" if is_child else "恢复双重知情授权"
    revoked_text = "撤回监护人知情授权，停止一切位置数据处理" if is_child else "撤回知情授权，停止一切位置数据处理"
    log_action(
        elder.id, "授权变更", "监护人",
        granted_text if granted else revoked_text,
        consent_ok=True,
    )
    return elder


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def _parse_dt(s: str) -> float:
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo:
            dt = dt.astimezone(timezone(timedelta(hours=8))).replace(tzinfo=None)
        return dt.timestamp()
    except Exception:
        return 0.0


def sign_receipt(elder_id: str) -> str:
    payload = _b64url(json_lib.dumps(
        {"v": 1, "e": elder_id, "g": 1, "t": datetime.now().isoformat(timespec="seconds")},
        separators=(",", ":"),
    ).encode())
    sig = hmac_lib.new(CONSENT_SECRET.encode(), payload.encode(), hashlib.sha256).hexdigest()
    return f"{payload}.{sig}"


def verify_receipt(receipt: str, elder_id: str) -> bool:
    if not receipt or "." not in receipt:
        return False
    payload, sig = receipt.split(".", 1)
    try:
        claims = json_lib.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        if claims.get("v") != 1 or claims.get("e") != elder_id or claims.get("g") != 1:
            return False
        expected = hmac_lib.new(CONSENT_SECRET.encode(), payload.encode(), hashlib.sha256).hexdigest()
        return hmac_lib.compare_digest(expected, sig)
    except Exception:
        return False


def receipt_ts(receipt: str) -> float:
    try:
        payload = receipt.split(".")[0]
        claims = json_lib.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        return _parse_dt(claims.get("t", ""))
    except Exception:
        return 0.0


def consent_ok(elder: ElderProfile, receipt: str) -> bool:
    """授权闸门：凭据验签优先（跨实例一致），无凭据时退回服务端内存状态。

    验签通过但内存状态未同步时，先 set_consent 同步（写入审计日志）；
    若内存记录的撤回时间晚于凭据签发时间，则凭据失效（撤回优先）。
    """
    if verify_receipt(receipt, elder.id):
        c = elder.consent
        if c.revoked and c.revoked_at and _parse_dt(c.revoked_at.isoformat()) > receipt_ts(receipt):
            return False
        if not consent_granted(elder):
            set_consent(elder, True)
        return True
    return consent_granted(elder)
