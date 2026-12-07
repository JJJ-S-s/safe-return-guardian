/* 演示用模拟数据：老人档案、活动地点、应急资源 POI、地名锚点（与本地 Python 版 mock_data.py 一致，坐标 WGS-84）。 */

export interface ConsentScope {
  guardian_signed: boolean;
  guardian_signed_at: string | null;
  elder_signed: boolean;
  elder_signed_at: string | null;
  revoked: boolean;
  revoked_at: string | null;
  scope_description: string;
}

export interface EmergencyContact {
  name: string;
  relation: string;
  phone: string;
}

export interface ElderProfile {
  id: string;
  name: string;
  age: number;
  gender: string;
  diagnosis: string;
  appearance: string;
  home_address: string;
  home_location: number[];
  daily_habits: string;
  medical_notes: string;
  emergency_contacts: EmergencyContact[];
  geofence_center: number[];
  geofence_radius_m: number;
  consent: ConsentScope;
  /** 监护对象类型：elder 老人（默认）/ child 儿童（授权规则不同，见 state.ts） */
  person_type?: "elder" | "child";
  /** 儿童登记时的监护人联系电话（《个保法》未成年人须监护人同意） */
  guardian_phone?: string;
  /** 是否为监护人通过「人员信息登记」窗口自定义登记（true 时数据仅存服务内存） */
  custom?: boolean;
}

export interface TrackPoint {
  ts: string;
  lng: number;
  lat: number;
  place: string;
  source: string;
}

export interface EmergencyResource {
  name: string;
  category: string;
  address: string;
  phone: string;
  distance_m: number;
  location: number[];
  note: string;
}

export interface RiskSignal {
  rule: string;
  level: string;
  detail: string;
}

export const MOCK_ELDER_MAP: Record<string, ElderProfile> = {
  "wang-xiulan": {
    id: "wang-xiulan",
    name: "王秀兰",
    age: 78,
    gender: "女",
    diagnosis: "阿尔茨海默病（中期），方向感明显减退，有走失史一次",
    appearance: "身高约158cm，体态偏瘦，花白短发，讲话带北京口音，常背深蓝色斜挎布包，佩戴红色定位手表",
    home_address: "北京市海淀区花园路街道塔院小区12号楼",
    home_location: [116.3542, 39.9792],
    daily_habits: "早6点半起床，上午到元大都城垣遗址公园散步，下午15点左右到塔院菜市场买菜，17点前回家；午休习惯固定",
    medical_notes: "每日早晚饭后服用多奈哌齐；轻度高血压；走路速度慢，不携带手机，仅佩戴定位手表",
    emergency_contacts: [
      { name: "王强", relation: "儿子（监护人）", phone: "138****6210" },
      { name: "赵阿姨", relation: "社区志愿者邻居", phone: "139****3355" },
    ],
    geofence_center: [116.3542, 39.9792],
    geofence_radius_m: 500.0,
    consent: {
      guardian_signed: false,
      guardian_signed_at: null,
      elder_signed: false,
      elder_signed_at: null,
      revoked: false,
      revoked_at: null,
      scope_description: "位置安全研判、应急资源检索、寻人材料生成；位置数据仅用于走失防护与应急寻回",
    },
  },
  "li-jianguo": {
    id: "li-jianguo",
    name: "李建国",
    age: 82,
    gender: "男",
    diagnosis: "血管性认知障碍，近期记忆力下降，对时间感知混乱",
    appearance: "身高约172cm，偏胖，灰白寸头，戴老花镜，常穿深灰色夹克，拄黑色手杖",
    home_address: "北京市朝阳区安华里小区6号楼",
    home_location: [116.4050, 39.9700],
    daily_habits: "上午到安贞附近公园棋友亭下棋，中午回家午休，傍晚在小区内遛弯",
    medical_notes: "高血压、糖尿病，随身药品在家；佩戴定位手表，手机仅在家使用",
    emergency_contacts: [
      { name: "李梅", relation: "女儿（监护人）", phone: "137****8842" },
      { name: "陈师傅", relation: "社区网格员", phone: "136****9027" },
    ],
    geofence_center: [116.4050, 39.9700],
    geofence_radius_m: 400.0,
    consent: {
      guardian_signed: false,
      guardian_signed_at: null,
      elder_signed: false,
      elder_signed_at: null,
      revoked: false,
      revoked_at: null,
      scope_description: "位置安全研判、应急资源检索、寻人材料生成；位置数据仅用于走失防护与应急寻回",
    },
  },
};

/** 老人日常活动地点（轨迹模拟与手动指定位置的数据源）。 */
export const PLACE_TABLE: Record<string, Record<string, number[]>> = {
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
};

/** 降级模式应急资源（真实机构名，坐标为演示近似值）。 */
export const MOCK_POI_TABLE: EmergencyResource[] = [
  { name: "花园路派出所", category: "派出所", address: "北京市海淀区花园路街道塔院小区南侧", phone: "010-62361110", distance_m: 0, location: [116.3568, 39.9768], note: "" },
  { name: "学院路派出所", category: "派出所", address: "北京市海淀区学院路39号附近", phone: "010-62321234", distance_m: 0, location: [116.3441, 39.9831], note: "" },
  { name: "东升派出所", category: "派出所", address: "北京市海淀区东升镇文教产业园", phone: "010-62981234", distance_m: 0, location: [116.3460, 39.9900], note: "" },
  { name: "北京大学第三医院", category: "医院", address: "北京市海淀区花园北路49号", phone: "010-82266699", distance_m: 0, location: [116.3610, 39.9832], note: "" },
  { name: "学院路社区卫生服务中心", category: "医院", address: "北京市海淀区学院路街道健翔桥南侧", phone: "010-62334567", distance_m: 0, location: [116.3452, 39.9789], note: "" },
  { name: "海淀医院", category: "医院", address: "北京市海淀区中关村大街29号", phone: "010-62583042", distance_m: 0, location: [116.3380, 39.9700], note: "" },
  { name: "海淀区救助管理站", category: "救助站", address: "北京市海淀区清河街道（演示参考位置）", phone: "010-62912345", distance_m: 0, location: [116.3300, 39.9650], note: "" },
  { name: "北京市救助管理总站", category: "救助站", address: "北京市朝阳区大屯路（演示参考位置）", phone: "010-64312345", distance_m: 0, location: [116.4100, 39.9930], note: "" },
];

/** 走失演练终点（陌生区域）。 */
export const LOST_DESTINATION: Record<string, [string, number[]]> = {
  "wang-xiulan": ["清河桥辅路（陌生区域）", [116.3380, 39.9950]],
  "li-jianguo": ["太阳宫桥公交站（陌生区域）", [116.4300, 39.9680]],
};

/** 降级逆地理编码锚点：返回最近锚点描述（含活动地点与走失终点，保证位置描述一致）。 */
export const LANDMARK_TABLE: [string, number[]][] = [
  ["塔院小区一带（海淀区花园路街道）", [116.3542, 39.9792]],
  ["塔院菜市场周边", [116.3578, 39.9812]],
  ["元大都城垣遗址公园花园路段", [116.3498, 39.9746]],
  ["北京大学第三医院周边", [116.3610, 39.9832]],
  ["学院路沿线", [116.3441, 39.9831]],
  ["北三环西路沿线", [116.3450, 39.9650]],
  ["安华里小区一带（朝阳区安贞街道）", [116.4050, 39.9700]],
  ["安贞公园棋友亭周边", [116.4022, 39.9755]],
  ["安贞医院周边", [116.4030, 39.9788]],
  ["北三环安贞桥附近", [116.4020, 39.9670]],
  ["健翔桥附近", [116.3450, 39.9880]],
  ...Object.values(PLACE_TABLE).flatMap((places) =>
    Object.entries(places).filter(([n]) => n !== "家").map(([n, loc]) => [n, loc] as [string, number[]])
  ),
  ...Object.values(LOST_DESTINATION).map(([name, loc]) => [name, loc] as [string, number[]]),
];

export function getElder(elderId: string): ElderProfile {
  const e = MOCK_ELDER_MAP[elderId];
  if (!e) throw new Error("老人不存在");
  return e;
}

/** 为自定义登记人员生成演示用地点表：家（登记坐标）+ 两个就近预设活动点 + 走失演练终点，
    使轨迹模拟、手动指定位置、电子围栏等既有能力对登记人员同样可用。 */
export function registerCustomPlaces(id: string, home: number[]): void {
  const d = 0.004; // 约 400 米偏移，仅用于演示轨迹
  PLACE_TABLE[id] = {
    "家": [...home],
    "附近公园（登记预设）": [home[0] - d, home[1] + d / 2],
    "常去市场（登记预设）": [home[0] + d, home[1] - d / 2],
  };
  LOST_DESTINATION[id] = ["陌生街区（走失演练）", [home[0] - d * 1.5, home[1] + d * 1.5]];
}
