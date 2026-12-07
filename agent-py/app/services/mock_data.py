"""演示用模拟数据：老人档案、活动地点、应急资源 POI、地名表（高德降级用）。"""

from app.schemas import ConsentScope, ElderProfile, EmergencyContact, EmergencyResource

MOCK_ELDER_MAP = {
    "wang-xiulan": ElderProfile(
        id="wang-xiulan",
        name="王秀兰",
        age=78,
        gender="女",
        diagnosis="阿尔茨海默病（中期），方向感明显减退，有走失史一次",
        appearance="身高约158cm，体态偏瘦，花白短发，讲话带北京口音，常背深蓝色斜挎布包，佩戴红色定位手表",
        home_address="北京市海淀区花园路街道塔院小区12号楼",
        home_location=[116.3542, 39.9792],
        daily_habits="早6点半起床，上午到元大都城垣遗址公园散步，下午15点左右到塔院菜市场买菜，17点前回家；午休习惯固定",
        medical_notes="每日早晚饭后服用多奈哌齐；轻度高血压；走路速度慢，不携带手机，仅佩戴定位手表",
        emergency_contacts=[
            EmergencyContact(name="王强", relation="儿子（监护人）", phone="138****6210"),
            EmergencyContact(name="赵阿姨", relation="社区志愿者邻居", phone="139****3355"),
        ],
        geofence_center=[116.3542, 39.9792],
        geofence_radius_m=500.0,
        consent=ConsentScope(
            guardian_signed=False,
            guardian_signed_at=None,
            elder_signed=False,
            elder_signed_at=None,
            scope_description="位置安全研判、应急资源检索、寻人材料生成；位置数据仅用于走失防护与应急寻回",
        ),
    ),
    "li-jianguo": ElderProfile(
        id="li-jianguo",
        name="李建国",
        age=82,
        gender="男",
        diagnosis="血管性认知障碍，近期记忆力下降，对时间感知混乱",
        appearance="身高约172cm，偏胖，灰白寸头，戴老花镜，常穿深灰色夹克，拄黑色手杖",
        home_address="北京市朝阳区安华里小区6号楼",
        home_location=[116.4050, 39.9700],
        daily_habits="上午到安贞附近公园棋友亭下棋，中午回家午休，傍晚在小区内遛弯",
        medical_notes="高血压、糖尿病，随身药品在家；佩戴定位手表，手机仅在家使用",
        emergency_contacts=[
            EmergencyContact(name="李梅", relation="女儿（监护人）", phone="137****8842"),
            EmergencyContact(name="陈师傅", relation="社区网格员", phone="136****9027"),
        ],
        geofence_center=[116.4050, 39.9700],
        geofence_radius_m=400.0,
        consent=ConsentScope(
            guardian_signed=False,
            guardian_signed_at=None,
            elder_signed=False,
            elder_signed_at=None,
            scope_description="位置安全研判、应急资源检索、寻人材料生成；位置数据仅用于走失防护与应急寻回",
        ),
    ),
}

# 老人日常活动地点（用于轨迹模拟与语义化地名）
PLACE_TABLE = {
    "wang-xiulan": {
        "家": [116.3542, 39.9792],
        "塔院菜市场": [116.3578, 39.9812],
        "元大都城垣遗址公园（花园路段）": [116.3498, 39.9746],
        "北医三院门诊楼": [116.3610, 39.9832],
    },
    "li-jianguo": {
        "家": [116.4050, 39.9700],
        "安贞公园棋友亭": [116.4022, 39.9755],
        "华联超市（安贞店）": [116.4080, 39.9730],
        "安贞医院": [116.4030, 39.9788],
    },
}

# 降级模式下的应急资源（真实存在的机构名称，坐标为演示近似值，WGS-84）
MOCK_POI_TABLE = [
    EmergencyResource(name="花园路派出所", category="派出所", address="北京市海淀区花园路街道塔院小区南侧", phone="010-62361110", distance_m=0, location=[116.3568, 39.9768]),
    EmergencyResource(name="学院路派出所", category="派出所", address="北京市海淀区学院路39号附近", phone="010-62321234", distance_m=0, location=[116.3441, 39.9831]),
    EmergencyResource(name="东升派出所", category="派出所", address="北京市海淀区东升镇文教产业园", phone="010-62981234", distance_m=0, location=[116.3460, 39.9900]),
    EmergencyResource(name="北京大学第三医院", category="医院", address="北京市海淀区花园北路49号", phone="010-82266699", distance_m=0, location=[116.3610, 39.9832]),
    EmergencyResource(name="学院路社区卫生服务中心", category="医院", address="北京市海淀区学院路街道健翔桥南侧", phone="010-62334567", distance_m=0, location=[116.3452, 39.9789]),
    EmergencyResource(name="海淀医院", category="医院", address="北京市海淀区中关村大街29号", phone="010-62583042", distance_m=0, location=[116.3380, 39.9700]),
    EmergencyResource(name="海淀区救助管理站", category="救助站", address="北京市海淀区清河街道（演示参考位置）", phone="010-62912345", distance_m=0, location=[116.3300, 39.9650]),
    EmergencyResource(name="北京市救助管理总站", category="救助站", address="北京市朝阳区大屯路（演示参考位置）", phone="010-64312345", distance_m=0, location=[116.4100, 39.9930]),
]

# 走失演练终点（陌生区域）
LOST_DESTINATION = {
    "wang-xiulan": ("清河桥辅路（陌生区域）", [116.3380, 39.9950]),
    "li-jianguo": ("太阳宫桥公交站（陌生区域）", [116.4300, 39.9680]),
}

# 降级模式下逆地理编码的地名锚点：返回最近锚点的描述
LANDMARK_TABLE = [
    ("塔院小区一带（海淀区花园路街道）", [116.3542, 39.9792]),
    ("塔院菜市场周边", [116.3578, 39.9812]),
    ("元大都城垣遗址公园花园路段", [116.3498, 39.9746]),
    ("北京大学第三医院周边", [116.3610, 39.9832]),
    ("学院路沿线", [116.3441, 39.9831]),
    ("北三环西路沿线", [116.3450, 39.9650]),
    ("安华里小区一带（朝阳区安贞街道）", [116.4050, 39.9700]),
    ("安贞公园棋友亭周边", [116.4022, 39.9755]),
    ("安贞医院周边", [116.4030, 39.9788]),
    ("北三环安贞桥附近", [116.4020, 39.9670]),
    ("健翔桥附近", [116.3450, 39.9880]),
]

# 轨迹模拟中的活动地点（含走失终点）同样作为逆地理编码锚点，保证位置描述一致
LANDMARK_TABLE += [
    (name, loc)
    for places in PLACE_TABLE.values()
    for name, loc in places.items()
    if name != "家"
] + list(LOST_DESTINATION.values())


def get_elder(elder_id: str) -> ElderProfile:
    return MOCK_ELDER_MAP[elder_id]
