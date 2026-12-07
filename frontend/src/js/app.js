const { createApp, ref, nextTick } = Vue;

/* 归途守护 前端应用
 * 状态分区：看板（track/map）、工作台（chat/sections）、资源、材料、合规
 * 会话记忆：guardian × elder 组合 thread_id，切换时通过 /api/agent/history 恢复
 */
const app = createApp({
  setup() {
    const tabs = [
      { key: "dashboard", label: "监护看板" },
      { key: "chat", label: "智能体工作台" },
      { key: "resources", label: "应急资源" },
      { key: "notice", label: "寻人材料" },
      { key: "compliance", label: "授权与合规" },
    ];
    const tab = ref("dashboard");
    const elders = ref([]);
    const elderId = ref("");
    const guardians = ref([
      { id: "guardian-a", name: "监护人A（演示）" },
      { id: "guardian-b", name: "监护人B（演示）" },
    ]);
    const guardianId = ref("guardian-a");
    const status = ref({ llm_available: false, amap_available: false, realtime_available: false });

    const trackMode = ref("lost");
    const locationSource = ref("simulated"); // simulated / manual / realtime
    // 统一手动位置：工作台 / 应急资源 / 寻人材料三处共用同一变量，任一处选择全局生效
    const manualPlace = ref("");
    const places = ref([]);

    const trackData = ref(null);
    const chatMessages = ref([]);
    const chatInput = ref("");
    const sending = ref(false);

    const settingsOpen = ref(false);
    const settingsForm = ref({ deepseek_api_key: "", amap_key: "", location_gateway_url: "" });
    const settingsInfo = ref({ deepseek_configured: false, amap_configured: false, realtime_configured: false });

    const resData = ref(null);
    const resLoading = ref(false);
    const notice = ref(null);
    const noticeLoading = ref(false);
    // 寻人材料人工修正（反幻觉补救通道）
    const noticeEditing = ref(false);
    const noticeDraft = ref("");

    // 应急资源 → 路线弹窗
    const routeOpen = ref(false);
    const routeRes = ref(null);
    const routeCenter = ref(null); // [lng,lat] 老人最后已知位置
    const routeCenterName = ref("");
    const routeInfo = ref(null);   // /api/route 结果
    const routeLoading = ref(false);
    const guardianPos = ref(null); // 监护人位置（仅浏览器本地，不上传）
    const guardianMsg = ref("");

    // 人员信息登记（老人 / 儿童）
    const personOpen = ref(false);
    const personErr = ref("");
    const canCarryConsent = ref(false);
    const carryConsent = ref(false);
    const personForm = ref({
      person_type: "elder", name: "", age: 78, gender: "女",
      diagnosis: "", appearance: "", home_address: "",
      daily_habits: "", medical_notes: "",
      contact_name: "", contact_relation: "儿子", contact_phone: "",
      guardian_phone: "",
    });
    const consentBusy = ref(false);

    const elderDetail = ref(null);
    const audit = ref([]);
    const msgBox = ref(null);

    // 应急资源卡片说明与注意事项（点击地址弹窗使用）
    const CAT_META = {
      "派出所": { icon: "🚓", note: "报警时说明：老人/儿童姓名、年龄、认知障碍情况、最后出现时间与地点、体貌衣着特征；携带近期照片；申请调取沿途监控。" },
      "医院": { icon: "🏥", note: "接送老人优先挂急诊；携带医保卡、常用药物与病史用药清单；告知分诊护士认知障碍情况，防止走失再发生。" },
      "救助站": { icon: "🏠", note: "救助站可为临时安置点：提供走失人员特征登记、临时食宿与寻亲协助；需配合身份核验登记，接回时携带身份证明材料。" },
    };

    const quickAsks = [
      { icon: "🛡️", text: "研判当前风险", payload: "请研判老人当前的位置安全风险" },
      { icon: "🚑", text: "查找附近应急资源", payload: "请检索老人附近的派出所、医院和救助站" },
      { icon: "📄", text: "生成寻人材料", payload: "请为老人生成寻人启事材料" },
      { icon: "❓", text: "系统能做什么", payload: "你能做什么？" },
    ];

    let map = null;
    let layers = null;
    const loaded = { res: false, notice: false };

    // 发布版由 index.html 注入 window.__API_BASE__="/functions/v1/app"；本地 FastAPI 版留空走同源 /api
    const API_BASE = window.__API_BASE__ || "";

    /* localStorage：登记档案自愈数据 + 监护对象选择 + 运行时设置（仅存本机浏览器） */
    const LS = {
      get(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v === null || v === undefined ? d : v; } catch (e) { return d; } },
      set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
      del(k) { try { localStorage.removeItem(k); } catch (e) {} },
    };
    const myPersons = LS.get("rgx_persons", {}); // id -> {input, granted, revoked}
    const receipts = LS.get("rgx_receipts", {}); // id -> 授权凭据（签署时签发，撤回即删；跨实例验签放行）
    // 全局授权状态：签署一次后所有人员自动继承，无需重复签署
    const globalConsent = LS.get("rgx_global_consent", { granted: false, signed_at: null });
    let healing = false;
    const trackBlocked = ref("");
    const resBlocked = ref("");
    const noticeBlocked = ref("");

    let consentFixing = false;
    const api = async (url, opts) => {
      const headers = { ...((opts && opts.headers) || {}) };
      // 每次请求都读取最新 localStorage，避免另一个窗口刚签署后本窗口仍持旧对象。
      const latestReceipts = LS.get("rgx_receipts", receipts);
      Object.keys(receipts).forEach((id) => delete receipts[id]);
      Object.assign(receipts, latestReceipts || {});
      if (receipts[elderId.value]) headers["X-Consent-Receipt"] = receipts[elderId.value];
      const resp = await fetch(API_BASE + url, { ...(opts || {}), headers });
      if (!resp.ok) {
        let detail = resp.statusText;
        try { detail = (await resp.json()).detail || detail; } catch (e) {}
        if (!healing && String(detail).includes("监护对象不存在") && myPersons[elderId.value]) {
          /* 服务端实例回收导致登记档案丢失：按本机保存的登记信息以同一 id 幂等重建并恢复授权意向后重试 */
          healing = true;
          try {
            const rec = myPersons[elderId.value];
            await fetch(API_BASE + "/api/persons", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...rec.input, id: elderId.value }) });
            if (rec.granted || rec.revoked) {
              const cr = await fetch(API_BASE + `/api/elders/${elderId.value}/consent`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ granted: rec.granted }) });
              const cj = await cr.json().catch(() => null);
              if (cj && cj.receipt) { receipts[elderId.value] = cj.receipt; LS.set("rgx_receipts", receipts); }
            }
            elders.value = await api("/api/elders");
            return await api(url, opts);
          } finally { healing = false; }
        }
        /* 403 授权拦截自愈：全局已授权但当前实例未同步 → 自动补签 + 重试 */
        if (!consentFixing && resp.status === 403 && /授权/.test(String(detail))) {
          const freshGlobal = LS.get("rgx_global_consent", { granted: false });
          if (freshGlobal.granted && elderId.value) {
            consentFixing = true;
            try {
              const cr = await fetch(API_BASE + `/api/elders/${elderId.value}/consent`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ granted: true }),
              });
              const cj = await cr.json().catch(() => null);
              if (cj && cj.receipt) {
                receipts[elderId.value] = cj.receipt;
                LS.set("rgx_receipts", receipts);
              }
              return await api(url, opts);
            } finally { consentFixing = false; }
          }
        }
        throw new Error(detail);
      }
      return resp.json();
    };

    const guardianName = () => (guardians.value.find((g) => g.id === guardianId.value) || {}).name || guardianId.value;

    const levelClass = (lv) => ({ "无风险": "lv-none", "低风险": "lv-low", "中风险": "lv-medium", "高风险": "lv-high" }[lv] || "lv-none");
    const intentLabel = (i) => ({ risk: "位置研判", resource: "资源检索", notice: "材料生成", chat: "咨询", blocked: "授权拦截" }[i] || i);
    const renderMd = (t) => { try { return marked.parse(t || "", { breaks: true }); } catch (e) { return t; } };
    const fmtTime = (ts) => {
      if (!ts) return "";
      const d = new Date(ts);
      const p = (n) => String(n).padStart(2, "0");
      return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    };

    /* ---------- 地图（高德瓦片 GCJ-02 纠偏） ---------- */

    const wgs2gcj = (() => {
      const tlat = (x, y) => {
        let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
        ret += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
        ret += (20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin(y / 3.0 * Math.PI)) * 2.0 / 3.0;
        ret += (160.0 * Math.sin(y / 12.0 * Math.PI) + 320.0 * Math.sin(y * Math.PI / 30.0)) * 2.0 / 3.0;
        return ret;
      };
      const tlng = (x, y) => {
        let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
        ret += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
        ret += (20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin(y / 3.0 * Math.PI)) * 2.0 / 3.0;
        ret += (150.0 * Math.sin(y / 12.0 * Math.PI) + 300.0 * Math.sin(y / 30.0 * Math.PI)) * 2.0 / 3.0;
        return ret;
      };
      return (lng, lat) => {
        const a = 6378245.0, ee = 0.00669342162296594323;
        let dLat = tlat(lng - 105.0, lat - 35.0);
        let dLng = tlng(lng - 105.0, lat - 35.0);
        const radLat = lat / 180.0 * Math.PI;
        let magic = Math.sin(radLat);
        magic = 1 - ee * magic * magic;
        const sqrtMagic = Math.sqrt(magic);
        dLat = (dLat * 180.0) / ((a * (1 - ee)) / (magic * sqrtMagic) * Math.PI);
        dLng = (dLng * 180.0) / (a / sqrtMagic * Math.cos(radLat) * Math.PI);
        return [lat + dLat, lng + dLng];
      };
    })();

    /* 地图点选得到的是 GCJ-02 火星坐标，入库统一按 WGS-84 存储，这里做一次近似逆变换（误差约 1 米） */
    const gcj2wgs = (lng, lat) => {
      const [glat, glng] = wgs2gcj(lng, lat);
      return [lng - (glng - lng), lat - (glat - lat)];
    };
    /* 直线距离（米）：入参均为 [lng, lat] */
    const hav = (a, b) => {
      const R = 6371000, rad = Math.PI / 180;
      const dLat = (b[1] - a[1]) * rad, dLng = (b[0] - a[0]) * rad;
      const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLng / 2) ** 2;
      return 2 * R * Math.asin(Math.sqrt(s));
    };
    /* Leaflet 坐标序（[lat,lng]）版本 */
    const distLL = (a, b) => hav([a[1], a[0]], [b[1], b[0]]);
    const fmtDur = (s) => { const m = Math.max(1, Math.round(s / 60)); return m >= 60 ? `${Math.floor(m / 60)}小时${m % 60}分` : `${m}分钟`; };

    const initMap = () => {
      if (map) return;
      map = L.map("map").setView([39.979, 116.354], 14);
      L.tileLayer("https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=7&x={x}&y={y}&z={z}", {
        maxZoom: 18, subdomains: ["1", "2", "3", "4"], attribution: "&copy; 高德地图（演示）",
      }).addTo(map);
      layers = L.layerGroup().addTo(map);
    };

    const drawMap = () => {
      if (!map || !trackData.value || !elderDetail.value) return;
      layers.clearLayers();
      const pts = trackData.value.points.map((p) => wgs2gcj(p.lng, p.lat));
      const elder = elderDetail.value;
      const home = wgs2gcj(elder.home_location[0], elder.home_location[1]);
      const fence = wgs2gcj(elder.geofence_center[0], elder.geofence_center[1]);
      L.circle([fence[0], fence[1]], {
        radius: elder.geofence_radius_m, color: "#2563eb", weight: 1.5, dashArray: "6 6", fillOpacity: 0.04,
      }).addTo(layers);
      L.polyline(pts, { color: "#2563eb", weight: 3, opacity: 0.85 }).addTo(layers);
      if (pts.length > 6) L.polyline(pts.slice(-6), { color: "#dc2626", weight: 3.5 }).addTo(layers);
      L.marker([home[0], home[1]], {
        icon: L.divIcon({ className: "home-icon", html: "🏠", iconSize: [30, 30], iconAnchor: [15, 15] }),
      }).addTo(layers).bindTooltip("家");
      const last = trackData.value.latest;
      const lastG = wgs2gcj(last.lng, last.lat);
      L.marker([lastG[0], lastG[1]], { icon: L.divIcon({ className: "me-icon", iconSize: [18, 18] }) })
        .addTo(layers)
        .bindTooltip(`最新位置：${last.place}（${fmtTime(last.ts)}）`);
      const bounds = L.latLngBounds(pts.concat([home]));
      map.fitBounds(bounds.pad(0.25));
    };

    const loadTrack = async (manual) => {
      try {
        trackData.value = await api(`/api/elders/${elderId.value}/track?mode=${trackMode.value}`);
        trackBlocked.value = "";
        drawMap();
        if (manual && tab.value !== "dashboard") tab.value = "dashboard";
      } catch (e) {
        if (/授权/.test(e.message)) trackBlocked.value = e.message;
        else alert("轨迹加载失败：" + e.message);
      }
    };

    /* ---------- 会话记忆：监护人 × 老人 thread 恢复 ---------- */

    const loadHistory = async () => {
      try {
        const h = await api(`/api/agent/history?guardian_id=${encodeURIComponent(guardianId.value)}&elder_id=${elderId.value}`);
        if (h.exists) {
          chatMessages.value = h.messages.map((m) => ({ role: m.role === "human" ? "user" : "ai", text: m.content, intent: "" }));
          // 把会话最新的三块状态挂到最后一条 AI 消息，实现刷新后恢复
          if (h.sections && chatMessages.value.length) {
            const lastAi = [...chatMessages.value].reverse().find((m) => m.role === "ai");
            if (lastAi) lastAi.sections = h.sections;
          }
        } else {
          chatMessages.value = [];
        }
      } catch (e) {
        chatMessages.value = [];
      }
      if (!chatMessages.value.length) {
        chatMessages.value = [{
          role: "ai",
          text: `${guardianName()} 您好，我是「归途守护」智能体。我可以在双授权前提下进行**位置安全研判**、**应急资源检索**与**寻人材料生成**。每个监护人的会话相互独立、可追溯。`,
          intent: "",
        }];
      }
      scrollBottom();
    };

    const loadPlaces = async () => {
      try {
        places.value = (await api(`/api/elders/${elderId.value}/places`)).places;
      } catch (e) { places.value = []; }
    };

    const loadElderDetail = async () => { elderDetail.value = await api(`/api/elders/${elderId.value}`); };
    const loadAudit = async () => { audit.value = await api(`/api/audit?elder_id=${elderId.value}`); };
    const loadStatus = async () => { status.value = await api("/api/status"); };
    const hasCurrentConsent = () => {
      const d = elderDetail.value;
      if (!d || !d.consent || d.consent.revoked) return false;
      return !!d.consent.guardian_signed && (d.person_type === "child" || !!d.consent.elder_signed);
    };

    const refreshCurrentConsent = async () => {
      if (!elderId.value) return;
      await Promise.all([loadElderDetail(), loadAudit()]);
      if (hasCurrentConsent()) {
        trackBlocked.value = "";
        resBlocked.value = "";
        noticeBlocked.value = "";
        await loadTrack();
        if (tab.value === "resources") await loadResources();
        if (tab.value === "notice") await genNotice();
      } else {
        // 全局已授权但当前对象未授权：自动补签（签署一次授权 = 所有人员自动继承）
        const freshGlobal = LS.get("rgx_global_consent", { granted: false });
        if (freshGlobal.granted && elderId.value) {
          try {
            const r = await api(`/api/elders/${elderId.value}/consent`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ granted: true }),
            });
            if (r.receipt) {
              receipts[elderId.value] = r.receipt;
              LS.set("rgx_receipts", receipts);
              elderDetail.value.consent = r.consent;
              trackBlocked.value = "";
              resBlocked.value = "";
              noticeBlocked.value = "";
              await loadTrack();
              if (tab.value === "resources") await loadResources();
              if (tab.value === "notice") await genNotice();
              return;
            }
          } catch (e) { console.warn("[auto-grant]", e); }
        }
        trackData.value = null;
        resData.value = null;
        notice.value = null;
        trackBlocked.value = elderDetail.value?.consent?.revoked
          ? "授权已撤回，系统已停止处理该对象的位置数据。"
          : "尚未完成当前对象的知情授权。";
      }
    };

    /* ---------- 数据来源 / 设置 ---------- */

    const onSourceChange = async () => {
      if (locationSource.value === "manual" && !places.value.length) await loadPlaces();
    };

    const saveSettings = async () => {
      const body = {};
      if (settingsForm.value.deepseek_api_key.trim()) body.deepseek_api_key = settingsForm.value.deepseek_api_key.trim();
      if (settingsForm.value.amap_key.trim()) body.amap_key = settingsForm.value.amap_key.trim();
      if (settingsForm.value.location_gateway_url.trim()) body.location_gateway_url = settingsForm.value.location_gateway_url.trim();
      if (!Object.keys(body).length) { alert("请至少填写一项"); return; }
      settingsInfo.value = await api("/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      LS.set("rgx_settings", { ...LS.get("rgx_settings", {}), ...body });
      await loadStatus();
      alert("已保存（本机浏览器留存，服务重启后自动恢复）。LLM 状态：" + (status.value.llm_available ? "DeepSeek 已启用" : "降级规则模式"));
    };

    const clearKeys = async () => {
      settingsInfo.value = await api("/api/settings", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deepseek_api_key: "", amap_key: "", location_gateway_url: "" }),
      });
      settingsForm.value = { deepseek_api_key: "", amap_key: "", location_gateway_url: "" };
      LS.del("rgx_settings");
      await loadStatus();
      alert("已清空，回到降级演示模式");
    };

    /* ---------- 智能体对话（带 thread_id 与三块结构化输出） ---------- */

    const scrollBottom = () => nextTick(() => { if (msgBox.value) msgBox.value.scrollTop = msgBox.value.scrollHeight; });

    const agentPayload = (message) => ({
      elder_id: elderId.value,
      guardian_id: guardianId.value,
      message,
      track_mode: trackMode.value,
      location_source: locationSource.value,
      manual_place: manualPlace.value,
    });

    const send = async (text) => {
      const msg = (typeof text === "string" ? text : chatInput.value).trim();
      if (!msg || sending.value) return;
      chatInput.value = "";
      chatMessages.value.push({ role: "user", text: msg });
      sending.value = true;
      scrollBottom();
      try {
        const r = await api("/api/agent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(agentPayload(msg)),
        });
        chatMessages.value.push({ role: "ai", text: r.reply, intent: r.intent, sections: r.sections });
        if (r.intent === "resource" && r.sections && r.sections.resources) {
          resData.value = {
            latest_place_desc: r.sections.resources.latest_place,
            resources: r.sections.resources.items,
            last_seen_at: new Date().toISOString(),
            data_source: "agent",
            source_desc: "来自工作台检索结果",
          };
        }
        if (r.intent === "notice" && r.sections && r.sections.notice) notice.value = r.sections.notice;
        if (r.intent === "risk") await loadTrack();
      } catch (e) {
        chatMessages.value.push({ role: "ai", text: "请求失败：" + e.message });
      } finally {
        sending.value = false;
        scrollBottom();
      }
    };

    const quickAsk = (q) => send(q.payload);

    /* ---------- 资源 / 材料 / 授权 ---------- */

    const loadResources = async () => {
      resLoading.value = true;
      try {
        resData.value = await api(`/api/elders/${elderId.value}/resources?mode=${trackMode.value}` + (manualPlace.value ? `&manual_place=${encodeURIComponent(manualPlace.value)}` : ""));
        resBlocked.value = "";
      } catch (e) {
        if (/授权/.test(e.message)) {
          // 全局已授权但当前实例未同步：自动补签后重试一次
          const freshGlobal = LS.get("rgx_global_consent", { granted: false });
          if (freshGlobal.granted && elderId.value) {
            try {
              const cr = await fetch(API_BASE + `/api/elders/${elderId.value}/consent`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ granted: true }),
              });
              const cj = await cr.json().catch(() => null);
              if (cj && cj.receipt) {
                receipts[elderId.value] = cj.receipt;
                LS.set("rgx_receipts", receipts);
              }
              resData.value = await api(`/api/elders/${elderId.value}/resources?mode=${trackMode.value}` + (manualPlace.value ? `&manual_place=${encodeURIComponent(manualPlace.value)}` : ""));
              resBlocked.value = "";
              return;
            } catch (e2) {
              resBlocked.value = e2.message;
            }
          } else {
            resBlocked.value = e.message;
          }
        } else {
          alert("资源检索失败：" + e.message);
        }
      } finally {
        resLoading.value = false;
      }
    };

    const genNotice = async () => {
      noticeLoading.value = true;
      noticeEditing.value = false;
      try {
        const r = await api("/api/agent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(agentPayload("生成寻人启事")),
        });
        if (r.notice) notice.value = r.notice;
        else if (r.sections && r.sections.notice) notice.value = r.sections.notice;
        else alert(r.reply || "生成失败");
        noticeBlocked.value = "";
      } catch (e) {
        if (/授权/.test(e.message)) noticeBlocked.value = e.message;
        else alert("生成失败：" + e.message);
      } finally {
        noticeLoading.value = false;
      }
    };

    /* ---------- 寻人材料人工修正 ---------- */

    const startNoticeEdit = () => {
      noticeDraft.value = notice.value.body;
      noticeEditing.value = true;
    };
    const cancelNoticeEdit = () => { noticeEditing.value = false; };
    const saveNoticeEdit = async () => {
      const text = noticeDraft.value.trim();
      if (!text) { alert("修正内容不能为空"); return; }
      try {
        const r = await api("/api/notice-edit", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ guardian_id: guardianId.value, elder_id: elderId.value, body: text }),
        });
        notice.value = r.notice;
      } catch (e) {
        // 持久化失败时仍保留本地修正，不丢失监护人改动
        notice.value = { ...notice.value, body: text, edited: true, edited_at: new Date().toISOString().slice(0, 19) };
        alert("已保存到本页（服务端同步失败：" + e.message + "）");
      }
      noticeEditing.value = false;
    };

    /* ---------- 应急资源 → 路线弹窗（监护人位置仅浏览器本地计算，不上传） ---------- */

    let routeMap = null;
    let routeLayers = null;

    const drawRoutePanel = () => {
      if (!routeMap || !routeRes.value) return;
      routeLayers.clearLayers();
      const r = routeRes.value;
      const centerG = routeCenter.value ? wgs2gcj(routeCenter.value[0], routeCenter.value[1]) : null;
      const resG = wgs2gcj(r.location[0], r.location[1]);
      // 路线：优先高德真实路径（已是 GCJ-02）；未配置 Key 时直线示意（WGS→GCJ 转换后叠加）
      if (routeInfo.value && Array.isArray(routeInfo.value.path) && routeInfo.value.path.length > 1) {
        const pts = routeInfo.value.coord_source === "gcj02"
          ? routeInfo.value.path.map((p) => [p[1], p[0]])
          : routeInfo.value.path.map((p) => wgs2gcj(p[0], p[1]));
        L.polyline(pts, { color: "#1d6a58", weight: 4, opacity: 0.8, dashArray: routeInfo.value.source === "straight-line" ? "8 8" : null })
          .addTo(routeLayers);
      }
      if (centerG) {
        L.marker(centerG, { icon: L.divIcon({ className: "home-icon", html: "👤", iconSize: [28, 28], iconAnchor: [14, 14] }) })
          .addTo(routeLayers).bindTooltip(`老人最后位置：${routeCenterName.value}`);
      }
      L.marker(resG, { icon: L.divIcon({ className: "home-icon", html: CAT_META[r.category] ? CAT_META[r.category].icon : "📍", iconSize: [30, 30], iconAnchor: [15, 15] }) })
        .addTo(routeLayers).bindTooltip(`${r.category}：${r.name}`);
      if (guardianPos.value) {
        L.marker(guardianPos.value, { icon: L.divIcon({ className: "home-icon", html: "📍", iconSize: [28, 28], iconAnchor: [14, 14] }) })
          .addTo(routeLayers).bindTooltip("监护人位置（仅本机）");
      }
      const bounds = [];
      if (centerG) bounds.push(centerG);
      bounds.push(resG);
      if (guardianPos.value) bounds.push(guardianPos.value);
      if (routeInfo.value && routeInfo.value.path && routeInfo.value.path.length > 1) {
        const pts = routeInfo.value.coord_source === "gcj02"
          ? routeInfo.value.path.map((p) => [p[1], p[0]])
          : routeInfo.value.path.map((p) => wgs2gcj(p[0], p[1]));
        pts.forEach((p) => bounds.push(p));
      }
      if (bounds.length > 1) routeMap.fitBounds(L.latLngBounds(bounds).pad(0.2));
      else routeMap.setView(bounds[0] || [39.979, 116.354], 14);
    };

    const fetchRoute = async () => {
      routeLoading.value = true;
      routeInfo.value = null;
      try {
        if (routeCenter.value) {
          routeInfo.value = await api(`/api/route?from=${routeCenter.value[0]},${routeCenter.value[1]}&to=${routeRes.value.location[0]},${routeRes.value.location[1]}&mode=walking`);
        }
      } catch (e) {
        routeInfo.value = null;
      } finally {
        routeLoading.value = false;
        drawRoutePanel();
      }
    };

    const openRoute = async (r) => {
      routeRes.value = r;
      routeCenter.value = (resData.value && resData.value.center) || (elderDetail.value ? elderDetail.value.home_location : null);
      routeCenterName.value = (resData.value && resData.value.center_name) || (elderDetail.value ? "家" : "");
      guardianPos.value = null;
      guardianMsg.value = "";
      routeOpen.value = true;
      await nextTick();
      if (!routeMap) {
        routeMap = L.map("route-map");
        L.tileLayer("https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=7&x={x}&y={y}&z={z}", {
          maxZoom: 18, subdomains: ["1", "2", "3", "4"], attribution: "&copy; 高德地图（演示）",
        }).addTo(routeMap);
        routeLayers = L.layerGroup().addTo(routeMap);
        routeMap.on("click", (e) => {
          guardianPos.value = [e.latlng.lng, e.latlng.lat];
          guardianMsg.value = "已点选监护人位置（地图点选，仅本机计算）";
          drawRoutePanel();
        });
      }
      routeMap.invalidateSize();
      drawRoutePanel();
      setTimeout(() => { if (routeMap) routeMap.invalidateSize(); }, 80);
      await fetchRoute();
    };

    const closeRoute = () => { routeOpen.value = false; };

    const locateGuardian = () => {
      if (!navigator.geolocation) { guardianMsg.value = "当前浏览器不支持定位"; return; }
      guardianMsg.value = "正在获取监护人位置…";
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          // 浏览器 GPS 为 WGS-84，转 GCJ-02 后与底图叠加；数值仅在本机参与距离计算
          guardianPos.value = wgs2gcj(pos.coords.longitude, pos.coords.latitude);
          guardianMsg.value = "已获取监护人位置（仅本机计算，不上传服务器）";
          drawRoutePanel();
        },
        (err) => { guardianMsg.value = "定位失败：" + err.message + "（可在地图上直接点选位置）"; },
        { enableHighAccuracy: true, timeout: 8000 },
      );
    };

    /* 监护人相关距离：地图坐标系内计算（GCJ 内部差异≈真实距离），资源直线距离用后端返回值 */
    const guardianToRes = () => {
      if (!guardianPos.value || !routeRes.value) return null;
      return distLL(guardianPos.value, wgs2gcj(routeRes.value.location[0], routeRes.value.location[1]));
    };
    const guardianToElder = () => {
      if (!guardianPos.value || !routeCenter.value) return null;
      return distLL(guardianPos.value, wgs2gcj(routeCenter.value[0], routeCenter.value[1]));
    };

    /* ---------- 人员信息登记（老人 / 儿童；登记不等于授权） ---------- */

    let personMap = null;
    const personDraft = ref(null); // [lng,lat] WGS-84

    const openPerson = async () => {
      personForm.value = {
        person_type: "elder", name: "", age: 78, gender: "女",
        diagnosis: "", appearance: "", home_address: "",
        daily_habits: "", medical_notes: "",
        contact_name: "", contact_relation: "儿子", contact_phone: "",
        guardian_phone: "",
      };
      personDraft.value = null;
      personErr.value = "";
      canCarryConsent.value = hasCurrentConsent();
      carryConsent.value = canCarryConsent.value;
      personOpen.value = true;
      await nextTick();
      if (!personMap) {
        personMap = L.map("person-map").setView([39.979, 116.354], 13);
        L.tileLayer("https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=7&x={x}&y={y}&z={z}", {
          maxZoom: 18, subdomains: ["1", "2", "3", "4"], attribution: "&copy; 高德地图（演示）",
        }).addTo(personMap);
        personLayers = L.layerGroup().addTo(personMap);
        personMap.on("click", (e) => {
          personDraft.value = gcj2wgs(e.latlng.lng, e.latlng.lat);
          personLayers.clearLayers();
          L.marker(e.latlng, { icon: L.divIcon({ className: "home-icon", html: "🏠", iconSize: [28, 28], iconAnchor: [14, 14] }) })
            .addTo(personLayers).bindTooltip("家庭住址位置");
        });
      }
      personLayers.clearLayers();
      setTimeout(() => personMap.invalidateSize(), 50);
    };

    let personLayers = null;

    const closePerson = () => { personOpen.value = false; };

    const submitPerson = async () => {
      personErr.value = "";
      const f = personForm.value;
      if (!f.name.trim()) { personErr.value = "请填写称呼/姓名"; return; }
      if (!(Number(f.age) > 0 && Number(f.age) < 120)) { personErr.value = "请填写有效年龄"; return; }
      if (!f.contact_phone.trim()) { personErr.value = "请填写紧急联系人电话"; return; }
      if (f.person_type === "child" && !f.guardian_phone.trim()) { personErr.value = "未成年人须填写监护人联系电话（《个人信息保护法》要求）"; return; }
      if (!personDraft.value) { personErr.value = "请在地图上点击设置家庭住址位置"; return; }
      try {
        const input = { ...f, age: Number(f.age), home_location: personDraft.value };
        const p = await api("/api/persons", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
        });
        myPersons[p.id] = { input, granted: false, revoked: false };
        LS.set("rgx_persons", myPersons);

        // 全局已授权：自动为新人员签发凭据（签署一次 = 所有人员自动继承）
        const freshGlobal = LS.get("rgx_global_consent", { granted: false });
        let autoGranted = false;
        if (freshGlobal.granted) {
          try {
            const consentResult = await api(`/api/elders/${p.id}/consent`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ granted: true }),
            });
            if (consentResult.receipt) {
              receipts[p.id] = consentResult.receipt;
              LS.set("rgx_receipts", receipts);
            }
            myPersons[p.id].granted = true;
            LS.set("rgx_persons", myPersons);
            autoGranted = true;
          } catch (e) {
            delete receipts[p.id];
            LS.set("rgx_receipts", receipts);
          }
        }

        personOpen.value = false;
        elders.value = await api("/api/elders");
        elderId.value = p.id;
        await onElderChange();
        tab.value = "compliance";
        if (autoGranted) {
          alert(`已登记${p.person_type === "child" ? "儿童" : "老人"}「${p.name}」，并自动继承全局授权（签署一次 = 所有人员自动继承）。`);
        } else if (freshGlobal.granted) {
          alert(`已登记${p.person_type === "child" ? "儿童" : "老人"}「${p.name}」，授权继承失败，请手动在「授权与合规」页签署。`);
        } else {
          alert(`已登记${p.person_type === "child" ? "儿童" : "老人"}「${p.name}」。请先在「授权与合规」页完成知情授权（签署一次后所有人员自动继承）。`);
        }
      } catch (e) {
        personErr.value = "登记失败：" + e.message;
      }
    };

    const catMeta = (c) => CAT_META[c] || { icon: "📍", note: "" };

    const copyNotice = async () => {
      await navigator.clipboard.writeText(notice.value.body);
      alert("已复制到剪贴板");
    };

    const toggleConsent = async (granted) => {
      if (consentBusy.value) return;
      consentBusy.value = true;
      try {
        const r = await api(`/api/elders/${elderId.value}/consent`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ granted }),
        });
        elderDetail.value.consent = r.consent;
        if (r.receipt) { receipts[elderId.value] = r.receipt; LS.set("rgx_receipts", receipts); }
        else { delete receipts[elderId.value]; LS.set("rgx_receipts", receipts); }
        if (myPersons[elderId.value]) {
          myPersons[elderId.value].granted = granted;
          myPersons[elderId.value].revoked = !granted;
          LS.set("rgx_persons", myPersons);
        }
        // 全局授权状态：签署一次 = 所有人员自动继承
        if (granted) {
          LS.set("rgx_global_consent", { granted: true, signed_at: new Date().toISOString() });
        } else {
          LS.set("rgx_global_consent", { granted: false, signed_at: null });
        }
        loaded.res = false; loaded.notice = false;
        elders.value = await api("/api/elders");
        await refreshCurrentConsent();
      } catch (e) {
        alert("授权操作失败：" + e.message);
      } finally {
        consentBusy.value = false;
      }
    };

    /* ---------- 页面切换 / 身份切换 ---------- */

    const switchTab = async (key) => {
      tab.value = key;
      if (key === "resources" && !loaded.res) { loaded.res = true; await loadResources(); if (!resData.value) loaded.res = false; }
      if (key === "notice" && !loaded.notice) { loaded.notice = true; await genNotice(); if (!notice.value) loaded.notice = false; }
      if (key === "compliance") await loadAudit();
      if (key === "dashboard") nextTick(() => { initMap(); drawMap(); });
    };

    const onElderChange = async () => {
      trackData.value = null; trackBlocked.value = "";
      resData.value = null; resBlocked.value = "";
      notice.value = null; noticeEditing.value = false; noticeBlocked.value = ""; manualPlace.value = "";
      loaded.res = false; loaded.notice = false;
      LS.set("rgx_elder", elderId.value);

      // 切老人前：刷新本地登记人员 + 凭据（其他标签页或实例回收后恢复）
      Object.keys(receipts).forEach((k) => delete receipts[k]);
      Object.assign(receipts, LS.get("rgx_receipts", {}));
      Object.keys(myPersons).forEach((k) => delete myPersons[k]);
      Object.assign(myPersons, LS.get("rgx_persons", {}));

      // 确保所有登记人员在服务端存在（实例回收后批量重建 + 刷新列表）
      const curList = elders.value || [];
      const didRebuild = await ensureAllPersonsExist(curList);
      if (didRebuild) elders.value = await api("/api/elders");

      await Promise.all([loadElderDetail(), loadAudit(), loadPlaces()]);
      await loadHistory();
      await loadTrack();
      if (tab.value === "resources") await loadResources();
      if (tab.value === "notice") await genNotice();
    };

    const onGuardianChange = async () => {
      // 不同监护人独立 thread：切换即恢复该监护人的历史对话
      await loadHistory();
      scrollBottom();
    };

    const setTrackMode = async (m) => {
      trackMode.value = m;
      loaded.res = false; loaded.notice = false;
      await loadTrack();
      if (tab.value === "resources") await loadResources();
    };

    const onSharedStorage = async (event) => {
      if (event.storageArea !== localStorage) return;
      if (event.key === "rgx_receipts" || event.key === "rgx_persons") {
        const nextReceipts = LS.get("rgx_receipts", {});
        Object.keys(receipts).forEach((id) => delete receipts[id]);
        Object.assign(receipts, nextReceipts || {});

        const nextPersons = LS.get("rgx_persons", {});
        Object.keys(myPersons).forEach((id) => delete myPersons[id]);
        Object.assign(myPersons, nextPersons || {});

        try { await refreshCurrentConsent(); } catch (e) { console.warn("[consent-sync]", e); }
      }
    };
    window.addEventListener("storage", onSharedStorage);

    // 切回本标签页时：刷新凭据 + 同步服务端授权状态（解决"其他窗口显示未授权"）
    const onVisibility = async () => {
      if (document.visibilityState !== "visible") return;
      const fresh = LS.get("rgx_receipts", {});
      const changed = JSON.stringify(fresh) !== JSON.stringify(receipts);
      Object.keys(receipts).forEach((k) => delete receipts[k]);
      Object.assign(receipts, fresh);
      if (changed && elderId.value) {
        try { await refreshCurrentConsent(); } catch (e) { console.warn("[consent-visibility]", e); }
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    /** 确保所有 localStorage 中的登记人员在服务端存在（实例回收后批量重建） */
    const ensureAllPersonsExist = async (serverList) => {
      const freshPersons = LS.get("rgx_persons", {});
      Object.keys(myPersons).forEach((k) => delete myPersons[k]);
      Object.assign(myPersons, freshPersons);
      const serverIds = new Set(serverList.map((e) => e.id));
      const missing = Object.keys(myPersons).filter((pid) => !serverIds.has(pid));
      if (!missing.length) return false;
      let rebuilt = false;
      for (const pid of missing) {
        try {
          const rec = myPersons[pid];
          await fetch(API_BASE + "/api/persons", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...rec.input, id: pid }),
          });
          if (rec.granted) {
            const cr = await fetch(API_BASE + `/api/elders/${pid}/consent`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ granted: true }),
            });
            const cj = await cr.json().catch(() => null);
            if (cj && cj.receipt) { receipts[pid] = cj.receipt; }
          }
          rebuilt = true;
        } catch (e) { console.warn("[rebuild]", pid, e); }
      }
      if (rebuilt) LS.set("rgx_receipts", receipts);
      return rebuilt;
    };

    (async () => {
      /* 服务端设置是实例内存态：进站先按本机留存静默重注入 Key / 网关配置，再取状态 */
      const savedSettings = LS.get("rgx_settings", null);
      if (savedSettings && (savedSettings.deepseek_api_key || savedSettings.amap_key || savedSettings.location_gateway_url)) {
        try {
          const r = await fetch(API_BASE + "/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(savedSettings) });
          if (r.ok) settingsForm.value = { ...settingsForm.value, ...savedSettings };
        } catch (e) {}
      }
      const [s, list, st] = await Promise.all([api("/api/status"), api("/api/elders"), api("/api/settings")]);
      status.value = s;
      settingsInfo.value = st;
      elders.value = list;
      // 实例回收后登记人员可能丢失：批量重建 localStorage 中的人员
      const rebuilt = await ensureAllPersonsExist(list);
      if (rebuilt) elders.value = await api("/api/elders");
      const savedElder = LS.get("rgx_elder", "");
      if (savedElder && (elders.value.some((e) => e.id === savedElder) || myPersons[savedElder])) elderId.value = savedElder;
      else if (elders.value.length) elderId.value = elders.value[0].id;
      if (elderId.value) {
        await Promise.all([loadElderDetail(), loadAudit(), loadPlaces()]);
        nextTick(() => { initMap(); loadTrack(); });
        await loadHistory();
      }
    })();

    return {
      tabs, tab, switchTab, elders, elderId, onElderChange, guardians, guardianId, guardianName, onGuardianChange, status,
      trackMode, setTrackMode, trackData, loadTrack, trackBlocked,
      locationSource, manualPlace, places, onSourceChange,
      settingsOpen, settingsForm, settingsInfo, saveSettings, clearKeys,
      chatMessages, chatInput, send, sending, quickAsks, quickAsk, msgBox,
      resData, resLoading, resBlocked, loadResources, notice, noticeLoading, noticeBlocked, genNotice, copyNotice,
      noticeEditing, noticeDraft, startNoticeEdit, cancelNoticeEdit, saveNoticeEdit,
      routeOpen, routeRes, routeCenterName, routeInfo, routeLoading, guardianPos, guardianMsg,
      openRoute, closeRoute, locateGuardian, guardianToRes, guardianToElder, catMeta, fmtDur,
      personOpen, personForm, personErr, personDraft, openPerson, closePerson, submitPerson,
      canCarryConsent, carryConsent,
      elderDetail, audit, toggleConsent, consentBusy,
      levelClass, intentLabel, renderMd, fmtTime,
    };
  },
});
app.config.errorHandler = (err, inst, info) => {
  console.error("[vue-error]", err.message, "| info:", info, "| props:", JSON.stringify(inst?.props || {}));
  console.error(err.stack);
};
app.mount("#app");
