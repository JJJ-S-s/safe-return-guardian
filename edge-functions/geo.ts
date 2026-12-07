/* 几何与时间工具：球面距离、WGS-84→GCJ-02 纠偏、北京时间格式化（演示口径与本地 Python 版一致）。 */

export function haversineM(a: number[], b: number[]): number {
  const rad = (x: number) => (x * Math.PI) / 180;
  const [lng1, lat1, lng2, lat2] = [rad(a[0]), rad(a[1]), rad(b[0]), rad(b[1])];
  const dlat = lat2 - lat1;
  const dlng = lng2 - lng1;
  const h = Math.sin(dlat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dlng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

function transformLat(x: number, y: number): number {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.abs(x);
  if (x > 0.0) {
    ret += ((20.0 * Math.sin(6.0 * x * Math.PI) - 20.0) * 2.0) / 3.0;
    ret += ((20.0 * Math.sin(2.0 * x * Math.PI) + 40.0) * 2.0) / 3.0;
    ret += ((160.0 * Math.sin((x / 12.0) * Math.PI) + 320.0) * 2.0) / 3.0;
  }
  return ret;
}

function transformLng(x: number, y: number): number {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.abs(x);
  if (x > 0.0) {
    ret += ((20.0 * Math.sin(6.0 * x * Math.PI) - 20.0) * 2.0) / 3.0;
    ret += ((20.0 * Math.sin(2.0 * x * Math.PI) + 40.0) * 2.0) / 3.0;
    ret += ((150.0 * Math.sin((x / 12.0) * Math.PI) + 300.0) * 2.0) / 3.0;
  }
  return ret;
}

export function wgs84ToGcj02(lng: number, lat: number): number[] {
  const a = 6378245.0;
  const ee = 0.00669342162296594323;
  const dlat = transformLat(lng - 105.0, lat - 35.0);
  const dlng = transformLng(lng - 105.0, lat - 35.0);
  const radlat = (lat / 180.0) * Math.PI;
  let magic = 1 - ee * Math.sin(radlat) ** 2;
  const sqrtMagic = Math.sqrt(magic);
  const dLat = (dlat * 180.0) / (((a * (1 - ee)) / (magic * sqrtMagic)) * Math.PI);
  const dLng = (dlng * 180.0) / ((a / sqrtMagic) * Math.cos(radlat) * Math.PI);
  return [lng + dLng, lat + dLat];
}

/** 北京时间（Asia/Shanghai）墙钟的本地式 ISO 串：YYYY-MM-DDTHH:mm:ss（演示口径）。 */
export function isoBeijing(d: Date = new Date()): string {
  const s = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).format(d);
  return s.replace(" ", "T");
}

/** 解析时间戳为纪元毫秒：北京墙钟裸 ISO 串（无时区后缀）必须按 +08:00 解析，
    否则 JS 会按运行环境本地时区（Edge 上是 UTC）解析，导致时间差出现 8 小时偏差（静止分钟变负数）。 */
export function parseTs(ts: string): number {
  if (/[Zz]$/.test(ts) || /[+-]\d{2}:?\d{2}$/.test(ts)) return new Date(ts).getTime();
  return new Date(`${ts}+08:00`).getTime();
}

/** 北京时间分钟级种子（与 Python strftime("%Y%m%d%H%M") 等价）。 */
export function beijingMinuteSeed(d: Date = new Date()): string {
  return isoBeijing(d).slice(0, 16).replace(/[-T:]/g, "");
}
