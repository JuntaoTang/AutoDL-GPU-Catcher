// ==UserScript==
// @name         AutoDL 抢卡脚本
// @namespace    autodl-card-helper
// @version      1.0.0
// @homepageURL  https://github.com/JuntaoTang/AutoDL-GPU-Catcher
// @supportURL   https://github.com/JuntaoTang/AutoDL-GPU-Catcher/issues
// @updateURL    none
// @description  抢开机、抢新实例、克隆与普通容器无卡保活，支持刷新恢复和可选通知
// @match        https://www.autodl.com/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @connect      sctapi.ftqq.com
// @connect      *.push.ft07.com
// ==/UserScript==

(function () {
  'use strict';

  const VERSION = '1.0.0';
  const NAME = 'AutoDL 抢卡脚本';
  const KEY = 'autodl-helper-v1';
  const GiB = 1024 ** 3;
  const MIN_INTERVAL_SECONDS = 5;
  const DEFAULT_SETTINGS = { intervalSeconds: 10, sound: false, desktop: true, serverChan: false, sendKey: '' };
  const active = t => t?.status === 'active';
  const awaitingReconciliation = t => t?.status === 'cancelled' && !!t.intent;
  const monitored = t => active(t) || awaitingReconciliation(t);
  const uid = () => globalThis.crypto.randomUUID();
  const fresh = () => ({ version: 1, nextCycleAt: 0, settings: { ...DEFAULT_SETTINGS }, tasks: [], events: [], logs: [], keepers: [] });
  const clone = x => JSON.parse(JSON.stringify(x));
  // 只有确认未受理的前置校验错误，才允许清除创建意图并再次下单。
  const rejectedCodes = new Set(['AuthorizeFailed', 'AccountChanged', 'TORecharge', 'TORealName', 'MachineGpuNumUpdateFailed']);
  const canRemoveTask = t => !!t && !active(t) && !t.intent;
  function appendLog(state, at, text) {
    state.logs.unshift({ at, text });
    state.logs = state.logs.slice(0, 100);
  }
  function removeTask(state, id) {
    const task = state.tasks.find(t => t.id === id);
    if (!task) return;
    if (!canRemoveTask(task)) throw new Error('任务仍在运行或创建结果待核对，暂不能移除记录');
    state.tasks = state.tasks.filter(t => t.id !== id);
    state.events = state.events.filter(e => e.id !== id);
  }
  // 平台数据与主机筛选
  function compareVersion(a, b) {
    const parts = v => /^\d+(?:\.\d+)*$/.test(String(v).trim()) ? String(v).trim().split('.').map(Number) : null;
    const x = parts(a), y = parts(b);
    if (!x || !y) return null;
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] || 0) - (y[i] || 0);
      if (d) return Math.sign(d);
    }
    return 0;
  }
  function groupRegions(rows) {
    const groups = new Map();
    for (const r of rows) {
      if (r.visible !== 'all' || r.used_for !== 'all') continue;
      const key = r.data_center || r.region_name;
      if (!groups.has(key)) groups.set(key, { id: key, name: r.region_name, signs: [] });
      groups.get(key).signs.push(r.region_sign);
    }
    return [...groups.values()];
  }
  function flattenImages(nodes, path = [], out = []) {
    for (const node of nodes) {
      const label = node.label_name;
      if (node.children) flattenImages(node.children, [...path, String(label)], out);
      else if (label && typeof label === 'object' && label.uuid) out.push({
        type: 'base', uuid: label.uuid, name: [...path, label.v].join(' / '),
        chip_corp: label.chip_corp, cpu_arch: label.cpu_arch, cuda: label.v
      });
    }
    return out;
  }
  function regionalGpuOptions(rows, catalog) {
    // 保留暂时没有空闲卡的型号，仍可用它建立持续监控任务。
    const names = new Set(rows.flatMap(row => Object.keys(row)));
    return catalog.filter(g => names.has(g.gpu_name) && g.chip_corp !== 'cpu')
      .map(g => ({ ...g, id: g.gpu_name, name: g.gpu_name }));
  }
  function availableDrivers(rows) {
    return [...new Set(rows.map(r => String(r.driver_version || '').trim()).filter(v => compareVersion(v, '0') !== null))]
      .sort((a, b) => compareVersion(b, a));
  }
  function instanceDisplay(row) {
    return { gpu: row.snapshot_gpu_alias_name || row.gpu_name || '型号未知',
      status: row.status, tone: row.status === 'running' ? 'running' : shutdownStates.has(row.status) ? 'shutdown' : 'pending',
      mode: row.start_mode === 'non_gpu' ? '无卡模式' : '', count: row.req_gpu_amount || '?' };
  }
  function priceRange(c) {
    return { min: c.minGpuPriceYuan ?? c.exactGpuPriceYuan ?? 0, max: c.maxGpuPriceYuan ?? c.exactGpuPriceYuan ?? 0 };
  }
  function matchesPrice(quote, c) {
    const { min, max } = priceRange(c);
    return (!min || quote.gpuHourlyMilli >= Math.round(min * 1000) * c.gpuCount) &&
      (!max || quote.gpuHourlyMilli <= Math.round(max * 1000) * c.gpuCount);
  }
  const yuan = milli => Number((milli / 1000).toFixed(4));
  function matchesMachine(m, c) {
    if (!c.gpus.includes(m.gpu_name) || !(m.gpu_idle_num >= c.gpuCount)) return false;
    if (c.minCpuCores > 0 && !(m.cpu_per_gpu * c.gpuCount >= c.minCpuCores)) return false;
    if (c.minCpuPerGpu > 0 && !(m.cpu_per_gpu >= c.minCpuPerGpu)) return false;
    if (c.minMemoryGb > 0 && !(m.mem_per_gpu * c.gpuCount >= c.minMemoryGb * GiB)) return false;
    if ([3, 4, 5, 6].includes(Number(m.on_line))) return false;
    if (m.max_instance_num != null && Number(m.max_instance_num) <= Number(m.binding_instance_num)) return false;
    if (!c.regions.some(r => r.signs.includes(m.region_sign))) return false;
    const expandGb = Math.max(c.minExpandGb, c.expandGb);
    if (expandGb > 0 && !(m.max_data_disk_expand_size >= expandGb * GiB)) return false;
    if (c.driver.mode === 'minimum') {
      const d = compareVersion(m.driver_version, c.driver.value);
      if (d === null || d < 0) return false;
    }
    if (c.driver.mode === 'exact' && !c.driver.value.split(/[,，\s]+/).some(v => compareVersion(m.driver_version, v) === 0)) return false;
    if (c.image.chip_corp && c.image.chip_corp !== m.chip_corp) return false;
    if (c.image.cpu_arch && c.image.cpu_arch !== m.cpu_arch) return false;
    // 没有 CUDA 筛选项；只排除网站明确不兼容的镜像/主机组合。
    if (m.chip_corp === 'nvidia' && c.image.cuda && m.highest_cuda_version) {
      const d = compareVersion(m.highest_cuda_version, c.image.cuda);
      if (d !== null && d < 0) return false;
    }
    return true;
  }
  function sortMachines(rows, c) {
    const rank = m => [c.gpus.indexOf(m.gpu_name), c.regions.findIndex(r => r.signs.includes(m.region_sign))];
    return rows.filter(m => matchesMachine(m, c)).sort((a, b) => {
      const x = rank(a), y = rank(b);
      return x[0] - y[0] || x[1] - y[1] || String(a.machine_id).localeCompare(String(b.machine_id));
    });
  }
  // 创建与克隆
  function createPayload(task, machine) {
    const c = task.config, disk = c.expandGb * GiB;
    return { instance_info: { machine_id: machine.machine_id, charge_type: 'payg', req_gpu_amount: c.gpuCount,
      base_image_uuid: c.image.type === 'base' ? c.image.uuid : '',
      private_image_uuid: c.image.type === 'private' ? c.image.uuid : '',
      reproduction_uuid: '', reproduction_id: 0, cg_application_uuid: '',
      cg_application_info: { image_name: '', current_version_id: 0, current_version: '', image_id: 0 },
      instance_name: task.marker, expand_data_disk: disk },
    price_info: { coupon_id_list: [], machine_id: machine.machine_id, charge_type: 'payg',
      duration: 1, num: c.gpuCount, expand_data_disk: disk } };
  }
  function isGpuRunning(row) { return row.status === 'running' && row.start_mode === 'gpu'; }
  function cloneSourceConfig(source, snapshot, regions) {
    const machine = snapshot.machine_info_snapshot, image = snapshot.image;
    const region = groupRegions(regions).find(r => r.signs.includes(source.region_sign));
    const gpu = machine?.gpu_name || source.snapshot_gpu_alias_name;
    const extra = Number(snapshot.expand_data_disk_size ?? source.expand_data_disk_size);
    const base = Number(machine?.max_instance_disk_size);
    if (!region || !gpu || !image || !Number.isInteger(source.req_gpu_amount) || source.req_gpu_amount < 1 ||
      !Number.isFinite(extra) || extra < 0 || !Number.isFinite(base) || base <= 0) {
      throw new Error('无法确认源实例的地区、显卡或数据盘容量，保留任务等待核对');
    }
    return { gpus: [gpu], gpuCount: source.req_gpu_amount, regions: [region], driver: { mode: 'any', value: '' },
      minExpandGb: 0, expandGb: Math.ceil(extra / GiB), sourceDataBytes: base + extra,
      image: { type: source.private_image_uuid ? 'private' : 'base', uuid: source.private_image_uuid || image.image_name || '',
        name: '源实例系统盘', chip_corp: image.chip_corp, cpu_arch: image.cpu_arch, cuda: image.cuda_version },
      cloneImage: { base_image_uuid: image.image_type === 'public' ? image.image_name : '',
        private_image_uuid: source.private_image_uuid || '', reproduction_uuid: source.reproduction_uuid || '',
        reproduction_id: Number(source.reproduction_id) || 0, cg_application_uuid: snapshot.cg_application_uuid || '',
        cg_application_info: snapshot.cg_application_info || {} } };
  }
  function cloneTargetConfig(c, machine) {
    const base = Number(machine.max_instance_disk_size);
    if (!Number.isFinite(base) || base <= 0) return null;
    const expandGb = Math.max(c.expandGb, Math.ceil(Math.max(0, c.sourceDataBytes - base) / GiB));
    return { ...c, expandGb };
  }
  function applyCloneFilters(sourceConfig, filters) {
    if (!filters) return sourceConfig; // 兼容已保存的旧版克隆任务。
    const c = { ...sourceConfig, gpus: [...filters.gpus], gpuCount: filters.gpuCount,
      driver: { ...filters.driver }, minExpandGb: filters.minExpandGb, minMemoryGb: filters.minMemoryGb || 0,
      expandGb: Math.max(sourceConfig.expandGb, filters.expandGb) };
    validateNew({ ...c, image: { uuid: 'source-instance' } });
    return c; // 地区、镜像及源盘容量始终由源实例决定。
  }
  function clonePayload(task, machine) {
    const c = cloneTargetConfig(task.config, machine);
    if (!c) throw new Error('目标主机的数据盘容量未知');
    const payload = createPayload({ ...task, config: c }, machine);
    payload.instance_uuid = task.sourceUuid;
    Object.assign(payload.instance_info, c.cloneImage, { copy_data_disk_after_clone: true,
      keep_src_user_service_address_after_clone: false, ft_sparse: false });
    return payload;
  }
  function cloneDataReady(row) {
    return ['Succeed', 'Success'].includes(row.additional_info?.copy_data_disk_after_clone_status);
  }
  const shutdownStates = new Set(['shutdown', 'shutdown_by_starting_error', 'shutdown_by_running_error']);
  // API
  class ApiError extends Error {
    constructor(message, code = 'NetworkError', uncertain = false) {
      super(message); this.code = code; this.uncertain = uncertain;
    }
  }
  class Api {
    constructor(session, fetcher = (...args) => globalThis.fetch(...args)) { this.session = session; this.fetcher = fetcher; }
    async call(path, body, account) {
      const session = this.session();
      if (!session.token || !session.account) throw new ApiError('请登录 AutoDL，任务会在登录后继续', 'AuthorizeFailed');
      if (account && account !== session.account) throw new ApiError('当前账号与任务所属账号不同，等待切回原账号', 'AccountChanged');
      if (session.subUser) path = path.replace('/api/v1/', '/api/v1/sub_user/');
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const res = await this.fetcher(path, { method: body === undefined ? 'GET' : 'POST', credentials: 'include',
          headers: { Authorization: session.token, AppVersion: session.appVersion, 'Content-Type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: controller.signal });
        if (!res.ok) throw new ApiError(`接口 HTTP ${res.status}`, `HTTP${res.status}`, ![401, 403].includes(res.status));
        const json = await res.json();
        if (json.code !== 'Success') throw new ApiError(String(json.msg || json.code || '接口返回异常').slice(0, 240), json.code || 'InvalidResponse', !rejectedCodes.has(json.code));
        return json.data;
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError('网络中断或请求超时，等待下一轮核对', 'NetworkError', true);
      } finally { clearTimeout(timer); }
    }
    async pages(path, body, account) {
      const result = [];
      for (let page = 1; ; page++) {
        const { list, page_size = 90, result_total } = await this.call(path, { ...body, page_index: page, page_size: 90 }, account);
        result.push(...list);
        if (!list.length || (result_total != null ? result.length >= result_total : list.length < page_size)) return result;
      }
    }
    instances(account) { return this.pages('/api/v1/instance', { status: [], charge_type: [], name: '', sub_name: '' }, account); }
    machines(c, account, includeBusy = false) { return this.pages('/api/v1/user/machine/list', {
      charge_type: 'payg', gpu_type_name: c.gpus, gpu_idle_num: includeBusy ? 0 : c.gpuCount,
      region_sign_list: c.regions.flatMap(r => r.signs), default_order: true,
      machine_tag_name: [], mount_net_disk: false, cpu_arch: [], chip_corp: [],
      instance_disk_size_order: '', date_range: '', date_from: '', date_to: '', pay_price_order: '', gpu_idle_type: ''
    }, account); }
    powerOn(uuid, account, payload) {
      if (payload !== undefined && payload !== 'non_gpu') throw new ApiError('开机方式无效', 'InvalidMode');
      return this.call('/api/v1/instance/power_on', { instance_uuid: uuid, payload }, account);
    }
    powerOff(uuid, account) { return this.call('/api/v1/instance/power_off', { instance_uuid: uuid }, account); }
    async quote(task, machine) {
      const payload = task.kind === 'clone' ? clonePayload(task, machine) : createPayload(task, machine);
      const data = await this.call('/api/v1/order/price/preview', payload.price_info, task.account);
      // 与官网一致，最后一条 instance 折扣记录给出最终 GPU 费用。
      const instance = data.discount_list.filter(d => d.product_type === 'instance').at(-1);
      const gpuHourlyMilli = instance ? instance.origin_price - instance.total_reduction : data.origin_price;
      if (!(gpuHourlyMilli >= 0)) throw new ApiError('未读到有效折后报价', 'InvalidPrice');
      return { gpuHourlyMilli, diskDailyMilli: data.data_disk_info?.data_disk_deal_daily_price || 0 };
    }
    create(task, m) { return this.call('/api/v1/order/instance/create/payg', createPayload(task, m), task.account); }
    clone(task, m) { return this.call('/api/v1/order/instance/clone/payg', clonePayload(task, m), task.account); }
    snapshot(uuid, account) { return this.call(`/api/v1/instance/snapshot?instance_uuid=${encodeURIComponent(uuid)}`, undefined, account); }
    regions(account) { return this.call('/api/v1/region/list', undefined, account); }
    retryClone(uuid, account) { return this.call('/api/v1/instance/clone/retry', { instance_uuid: uuid }, account); }
    init(uuid, account) { return this.call('/api/v1/instance/init', { instance_uuid: uuid }, account); }
  }
  // 保活只处理正常关机的普通容器。控制台时间可能是 ISO 文本或可空时间对象。
  const HOUR = 3_600_000, DAY = 24 * HOUR, POWER_TIMEOUT = 180_000, CLOCK_SKEW = 30_000;
  const validDays = days => Number.isInteger(days) && days >= 1 && days <= 13;
  const ordinary = uuid => typeof uuid === 'string' && !!uuid.trim() && !uuid.startsWith('pro-');
  function instanceTime(raw) {
    if (raw && typeof raw === 'object') raw = raw.Valid === false ? null : raw.Time;
    if (typeof raw !== 'string') return 0;
    const parts = /^(\d{4}-\d\d-\d\d)[T ]([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?(Z|[+-]\d\d:\d\d)?$/.exec(raw);
    if (!parts) return 0;
    const date = new Date(parts[1]);
    if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== parts[1]) return 0;
    const ms = Date.parse(raw.replace(' ', 'T') + (parts[4] ? '' : '+08:00'));
    return ms > 0 ? ms : 0;
  }
  function keeperInfo(row, days, now = Date.now()) {
    const eligible = ordinary(row?.uuid) && row.status === 'shutdown';
    const stoppedAt = eligible ? Math.max(instanceTime(row.status_at), instanceTime(row.stopped_at)) : 0;
    return { stoppedAt, due: validDays(days) && stoppedAt > 0 && now - stoppedAt >= days * DAY };
  }
  const getKeeper = (s, account) => s.keepers?.find(k => k.account === account);
  const keeperBusy = (k, uuid) => !!uuid && (k?.cycle?.uuid === uuid || ((k?.enabled || k?.error) && k.uuids.includes(uuid)));
  const hasGpuTask = (s, account, uuid, name) => s.tasks.some(t => active(t) && t.account === account &&
    (t.instanceUuid === uuid || t.sourceUuid === uuid || (name && t.marker === name && !t.instanceUuid)));

  function setKeeper(s, account, uuids, days) {
    if (!account) throw new Error('请登录 AutoDL');
    if (!validDays(days)) throw new Error('连续关机天数须为 1 到 13 的整数');
    if (!Array.isArray(uuids) || !uuids.length || !uuids.every(ordinary)) throw new Error('请选择普通容器实例');
    if (uuids.some(uuid => hasGpuTask(s, account, uuid))) throw new Error('所选实例正在抢卡或克隆，不能同时保活');
    const old = getKeeper(s, account);
    if (old?.error) throw new Error('请先核对异常实例并解除保护');
    if (old?.cycle || old?.enabled) throw new Error('请先停止当前保活并等待本轮结束');
    s.keepers = (s.keepers || []).filter(k => k !== old);
    s.keepers.push({ id: uid(), account, enabled: true, days, uuids: [...new Set(uuids)],
      nextAt: 0, cycle: null, message: '已启用，等待首次检查' });
  }
  function disableKeeper(s, account) {
    const k = getKeeper(s, account);
    if (!k?.enabled) return;
    k.enabled = false;
    k.message = k.cycle ? '已停止后续保活，本轮仍将核实并关机，请保持页面打开' : '保活已停止';
  }
  function keeperSession(row, cycle, now) {
    if (row.status !== 'running' || row.start_mode !== 'non_gpu' || row.is_non_gpu === false || row.payload === 'gpu')
      throw new Error('无法确认无卡运行模式');
    const startedAt = instanceTime(row.started_at), statusAt = instanceTime(row.status_at);
    const stamp = startedAt || statusAt;
    if (!stamp || stamp < cycle.requestedAt - CLOCK_SKEW || stamp > now + CLOCK_SKEW ||
        instanceTime(row.stopped_at) > cycle.stoppedAt)
      throw new Error('无法确认本轮启动时间');
    return [startedAt, statusAt].join('/');
  }
  // 任务状态机
  class Engine {
    constructor({ api, read, update, now = Date.now }) { Object.assign(this, { api, read, update, now }); }
    async patch(id, fn) {
      return this.update(s => { const task = s.tasks.find(t => t.id === id); if (task && active(task)) return fn(task, s); });
    }
    async message(id, text) { await this.patch(id, t => { t.message = text; }); }
    async success(id, instance) {
      await this.patch(id, (t, s) => {
        t.status = 'success'; t.instanceUuid = instance.uuid; t.message = 'GPU 开机成功'; t.completedAt = this.now();
        s.events.push({ id: t.id, taskName: t.name, instanceUuid: instance.uuid, createdAt: this.now(),
          desktop: false, sound: false, server: false, serverAttempts: 0, nextAt: 0 });
        appendLog(s, this.now(), `${t.name}：GPU 开机成功 (${instance.uuid})`);
      });
    }
    async reconcileCancelled(id, rows) {
      await this.update(s => {
        const task = s.tasks.find(t => t.id === id);
        if (!awaitingReconciliation(task)) return;
        const found = rows.filter(row => row.name === task.marker);
        if (found.length === 1) { task.instanceUuid = found[0].uuid; task.intent = null; }
        task.message = found.length === 1 ? '已取消；已找到创建实例，请核对控制台计费' : `已取消；创建结果仍待核对：${task.marker}`;
      });
      // 仅核对已发出请求的结果，不执行开机、关机或重新创建。
    }
    async recordCreation(id, result) {
      const uuid = typeof result === 'string' ? result : result?.instance_uuid || result?.uuid;
      // 即使任务在请求期间被取消，也保留服务器返回的实例 UUID。
      await this.update(s => {
        const task = s.tasks.find(t => t.id === id);
        if (!task) return;
        if (uuid) { task.instanceUuid = uuid; task.intent = null; }
        task.message = active(task) ? (uuid ? '创建已受理，等待 GPU 运行' : '创建已受理，正在核对实例列表') : '已取消；创建请求已发送，请核对控制台';
      });
    }
    async handleError(id, error) {
      await this.patch(id, (t, s) => {
        t.errors = (t.errors || 0) + 1;
        t.nextAt = this.now() + Math.min(300_000, s.settings.intervalSeconds * 1000 * 2 ** Math.min(t.errors - 1, 5));
        const text = error.message || '发生异常，稍后重试';
        if (t.message !== text) appendLog(s, this.now(), `${t.name}：${text}`);
        t.message = text;
      });
    }
    async step(id) {
      let t = this.read().tasks.find(t => t.id === id);
      if (!monitored(t) || (t.nextAt || 0) > this.now()) return;
      try {
        const rows = await this.api.instances(t.account);
        t = this.read().tasks.find(t => t.id === id);
        if (awaitingReconciliation(t)) { await this.reconcileCancelled(id, rows); return; }
        if (!t || !active(t)) return;
        if (['new', 'clone'].includes(t.kind) && !t.instanceUuid) {
          const found = rows.filter(r => r.name === t.marker);
          if (found.length > 1) { await this.message(id, '发现多个同名创建结果，请在控制台核对；任务保留'); return; }
          if (found.length === 1) {
            await this.patch(id, t => { t.instanceUuid = found[0].uuid; t.intent = null; });
            t = this.read().tasks.find(t => t.id === id);
            if (!active(t)) return;
          } else if (t.intent) {
            await this.message(id, `创建结果待核对，持续查找实例 ${t.marker}，不会重复下单`); return;
          } else {
            if (t.kind === 'clone') {
              if (keeperBusy(getKeeper(this.read(), t.account), t.sourceUuid)) {
                await this.message(id, '克隆源受保活保护，请先到保活页核对实例'); return;
              }
              const source = rows.find(r => r.uuid === t.sourceUuid);
              if (!source) { await this.message(id, '等待源实例出现，未创建新实例'); return; }
              if (!shutdownStates.has(source.status)) {
                if (source.status === 'running' && (!t.lastAction || this.now() - t.lastAction.at >= 60_000)) {
                  if (!await this.patch(id, t => { t.lastAction = { type: 'off', at: this.now() }; return true; })) return;
                  await this.api.powerOff(source.uuid, t.account);
                }
                await this.message(id, '克隆前等待源实例关机；系统盘和数据盘都将复制'); return;
              }
              const config = applyCloneFilters(cloneSourceConfig(source, await this.api.snapshot(source.uuid, t.account), await this.api.regions(t.account)), t.targetFilters);
              if (!await this.patch(id, task => { task.config = config; return true; })) return;
              t = this.read().tasks.find(t => t.id === id);
              if (!active(t)) return;
            }
            const inventory = await this.api.machines(t.config, t.account);
            const machines = t.kind === 'clone' ? sortMachines(inventory.filter(m => {
              const c = cloneTargetConfig(t.config, m);
              return c && m.machine_id !== rows.find(r => r.uuid === t.sourceUuid)?.machine_id && matchesMachine(m, c);
            }), t.config) : sortMachines(inventory, t.config);
            if (!machines.length) { await this.message(id, '等待符合条件的空闲 GPU'); return; }
            let machine, quote;
            for (const candidate of machines) {
              if (!active(this.read().tasks.find(t => t.id === id))) return;
              const candidateQuote = await this.api.quote(t, candidate);
              if (matchesPrice(candidateQuote, t.config)) { machine = candidate; quote = candidateQuote; break; }
            }
            if (!machine) { await this.message(id, '等待折后单卡价格符合区间的空闲 GPU'); return; }
            const prepared = await this.patch(id, t => {
              t.quote = quote;
              t.intent = { at: this.now(), machineId: machine.machine_id };
              t.message = `正在创建：${machine.gpu_name} / ${machine.region_name || machine.region_sign}`;
              return clone(t);
            });
            if (!prepared || !active(this.read().tasks.find(t => t.id === id))) return;
            try {
              const result = prepared.kind === 'clone' ? await this.api.clone(prepared, machine) : await this.api.create(prepared, machine);
              await this.recordCreation(id, result);
            } catch (error) {
              if (error instanceof ApiError && error.uncertain === false) await this.update(s => {
                const task = s.tasks.find(t => t.id === id); if (task) task.intent = null;
              });
              throw error;
            }
            return;
          }
        }
        if (keeperBusy(getKeeper(this.read(), t.account), t.instanceUuid)) {
          await this.message(id, '保活保护中，请先到保活页核对实例'); return;
        }
        const row = rows.find(r => r.uuid === t.instanceUuid);
        if (!row) { await this.message(id, '等待实例出现在列表中；请确认实例未被释放'); return; }
        if (t.kind === 'clone' && row.status === 'created_clone_failed') {
          if (t.lastAction?.type === 'retryClone' && this.now() - t.lastAction.at < 60_000) return;
          if (!await this.patch(id, t => { t.lastAction = { type: 'retryClone', at: this.now() }; return true; })) return;
          await this.api.retryClone(row.uuid, t.account); await this.message(id, '重试原克隆实例，不重复创建'); return;
        }
        if (isGpuRunning(row)) {
          if (t.kind === 'clone' && !cloneDataReady(row)) {
            await this.message(id, `GPU 已运行，等待数据盘复制完成：${row.additional_info?.copy_data_disk_after_clone_status || '状态待确认'}`); return;
          }
          await this.success(id, row); return;
        }
        if (row.status === 'running' && row.start_mode === 'non_gpu') {
          if (t.lastAction?.type === 'off' && this.now() - t.lastAction.at < 60_000) {
            await this.message(id, '等待无卡实例关机完成'); return;
          }
          if (!await this.patch(id, t => { t.lastAction = { type: 'off', at: this.now() }; return true; })) return;
          await this.api.powerOff(row.uuid, t.account);
          await this.message(id, '已请求关闭无卡实例，等待关机完成');
        } else if (shutdownStates.has(row.status)) {
          if (t.lastAction?.type === 'on' && this.now() - t.lastAction.at < 30_000) {
            await this.message(id, '等待开机结果'); return;
          }
          if (!await this.patch(id, t => { t.lastAction = { type: 'on', at: this.now() }; return true; })) return;
          try { await this.api.powerOn(row.uuid, t.account); }
          catch (error) {
            if (error instanceof ApiError && error.uncertain === false) await this.patch(id, t => { t.lastAction = null; });
            throw error;
          }
          await this.message(id, '开机已受理，等待 GPU 运行');
        } else if (['new', 'clone'].includes(t.kind) && ['create_failed', 're_init_failed'].includes(row.status)) {
          if (t.lastAction?.type === 'init' && this.now() - t.lastAction.at < 60_000) return;
          if (!await this.patch(id, t => { t.lastAction = { type: 'init', at: this.now() }; return true; })) return;
          await this.api.init(row.uuid, t.account);
          await this.message(id, '请求重试创建原实例');
        } else await this.message(id, `等待实例状态变化：${row.status} / ${row.start_mode || '模式未知'}`);
        await this.patch(id, t => { t.errors = 0; });
      } catch (error) {
        await this.handleError(id, error);
      }
    }
    // 每次只推进一个阶段。写入操作意图后才发送电源请求，刷新不重放。
    async keeperStep(account) {
      const plan = getKeeper(this.read(), account);
      if (!plan || (!plan.enabled && !plan.cycle) || plan.nextAt > this.now()) return;
      const cycle = plan.cycle;
      const save = (change, log = false) => this.update(s => {
        const k = getKeeper(s, account);
        if (k?.id !== plan.id || (!k.enabled && !k.cycle) || k.cycle?.phase !== cycle?.phase) return false;
        k.readErrors = 0;
        if (change(k, s) === false) return false;
        if (log) appendLog(s, this.now(), '保活 · ' + k.message);
        return true;
      });
      const pause = (message, delay) => save(k => { k.message = message; k.nextAt = this.now() + delay; });
      const list = async () => {
        const rows = await this.api.instances(account);
        if (new Set(rows.map(r => r.uuid)).size !== rows.length) throw new Error('实例列表存在重复记录');
        return rows;
      };
      const busy = rows => rows.some(r => r.status === 'running' && r.start_mode === 'non_gpu');
      let writing = false;
      try {
        if (!validDays(plan.days) || !plan.uuids.length || !plan.uuids.every(ordinary))
          throw new Error('保活设置无效');
        if (cycle?.phase === 'submitting') throw new Error('页面中断，无卡开机请求未确认');
        const rows = await list(), now = this.now();
        if (!cycle) {
          const targets = rows.filter(r => plan.uuids.includes(r.uuid));
          const missing = plan.uuids.length - targets.length;
          const checks = targets.map(r => ({ uuid: r.uuid, status: r.status, ...keeperInfo(r, plan.days, now) }));
          const invalid = missing + checks.filter(r => r.status === 'shutdown' && (!r.stoppedAt || r.stoppedAt > now + CLOCK_SKEW)).length;
          const target = checks.filter(r => r.due).sort((a, b) => a.stoppedAt - b.stoppedAt)[0];
          if (!target) {
            await pause(invalid ? '已跳过 ' + invalid + ' 台缺失或关机时间异常的实例，请检查控制台' : '没有到期实例', HOUR);
            return;
          }
          if (busy(rows)) { await pause('已有无卡实例运行，稍后再检查', 300_000); return; }
          const latest = await list(), uuid = target.uuid;
          const selected = latest.find(r => r.uuid === uuid);
          const check = keeperInfo(selected, plan.days, this.now());
          if (busy(latest) || !check.due || check.stoppedAt !== target.stoppedAt) {
            await pause('实例状态已变化，本轮跳过', 60_000); return;
          }
          writing = await save((k, s) => {
            if (hasGpuTask(s, account, uuid, selected.name)) {
              k.message = '实例有冲突任务，请先取消抢卡或停止保活'; k.nextAt = this.now() + 60_000;
              return false;
            }
            k.cycle = { uuid, phase: 'submitting', requestedAt: this.now(), stoppedAt: target.stoppedAt };
            k.message = uuid + ' · 等待无卡开机'; k.nextAt = 0;
          }, true);
          if (!writing) return;
          await this.api.powerOn(uuid, account, 'non_gpu');
          await this.update(s => {
            const k = getKeeper(s, account);
            if (k?.id === plan.id && k.cycle?.phase === 'submitting') {
              k.cycle.phase = 'starting'; k.nextAt = this.now() + 5_000;
            }
          });
          return;
        }
        const { uuid, phase } = cycle;
        const row = rows.find(r => r.uuid === uuid);
        if (!row || !plan.uuids.includes(uuid)) throw new Error('保活目标缺失');
        if (phase === 'starting') {
          if (now - cycle.requestedAt > POWER_TIMEOUT) throw new Error('等待无卡开机超时');
          if (row.status !== 'running') {
            if (shutdownStates.has(row.status) && keeperInfo(row, plan.days, now).stoppedAt !== cycle.stoppedAt)
              throw new Error('等待启动时关机记录已改变');
            await pause('等待无卡开机', 10_000); return;
          }
          const sessionKey = keeperSession(row, cycle, now);
          await save(k => {
            Object.assign(k.cycle, { phase: 'holding', sessionKey, confirmedAt: now });
            k.nextAt = now + 60_000; k.message = uuid + ' · 已确认无卡运行，60 秒后复核并关机';
          }, true);
        } else if (phase === 'holding') {
          if (!Number.isFinite(cycle.confirmedAt) || now < cycle.confirmedAt + 60_000 || now - cycle.confirmedAt > 60_000 + POWER_TIMEOUT)
            throw new Error('计时异常或页面暂停过久，无法确认连续运行');
          if (keeperSession(row, cycle, now) !== cycle.sessionKey) throw new Error('实例已重新启动，取消关机');
          writing = await save((k, s) => {
            if (hasGpuTask(s, account, uuid, row.name)) throw new Error('实例正在抢卡或克隆');
            Object.assign(k.cycle, { phase: 'stopping', offAt: this.now() });
            k.nextAt = this.now() + 5_000; k.message = uuid + ' · 等待确认关机';
          }, true);
          if (writing) await this.api.powerOff(uuid, account);
        } else if (phase === 'stopping') {
          if (row.status === 'shutdown') {
            const { stoppedAt } = keeperInfo(row, plan.days, now);
            if (stoppedAt <= cycle.stoppedAt || stoppedAt < cycle.offAt - CLOCK_SKEW || stoppedAt > now + CLOCK_SKEW)
              throw new Error('未确认关机时间更新');
            await save(k => {
              k.cycle = null; k.nextAt = 0; k.message = uuid + ' · 已确认关机，保活完成';
              k.lastSuccessAt = now;
            }, true);
          } else if (now - cycle.offAt > POWER_TIMEOUT) throw new Error('等待关机超时');
          else await pause('等待确认关机', 10_000);
        } else throw new Error('无法识别保活进度');
      } catch (error) {
        await this.update(s => {
          const k = getKeeper(s, account);
          if (k?.id !== plan.id || (!k.enabled && !k.cycle)) return;
          if (!writing && /^(NetworkError|HTTP(?:408|429|5\d\d))$/.test(error.code) && (k.readErrors || 0) < 2) {
            k.readErrors = (k.readErrors || 0) + 1;
            k.message = '实例查询暂时失败，将重试（' + k.readErrors + '/2）';
            k.nextAt = this.now() + 10_000; return;
          }
          const reason = writing ? '电源请求结果未确认' : error.message;
          k.message = (k.cycle ? k.cycle.uuid + ' · ' : '') + reason + '。已停用，请核对实例状态和计费。';
          k.enabled = false; k.cycle = null; k.error = true;
          appendLog(s, this.now(), '保活 · ' + k.message);
        });
      }
    }
    async tick(account, runTasks = true) {
      if (account) await this.keeperStep(account);
      if (!runTasks) return;
      // 每个目标一轮最多一个写请求，独立完成；顺序提交避免库存和创建请求互相竞争。
      for (const t of this.read().tasks.filter(monitored)) await this.step(t.id);
    }
  }
  function serverChanUrl(key) {
    if (/^SCT[A-Za-z0-9]+$/.test(key)) return `https://sctapi.ftqq.com/${key}.send`;
    const match = key.match(/^sctp(\d+)t[A-Za-z0-9]+$/);
    if (match) return `https://${match[1]}.push.ft07.com/send/${key}.send`;
    throw new Error('SendKey 格式不正确，需要 SCT… 或 sctp…');
  }
  function validateNew(c) {
    if (!c.gpus?.length || !c.regions?.length || !c.image?.uuid) throw new Error('请选择 GPU、地区和镜像');
    if (!Number.isInteger(c.gpuCount) || c.gpuCount < 1) throw new Error('GPU 数量必须为正整数');
    if (![c.minExpandGb, c.expandGb].every(x => Number.isInteger(x) && x >= 0)) throw new Error('磁盘容量必须为非负整数');
    if (c.minMemoryGb !== undefined && (!Number.isFinite(c.minMemoryGb) || c.minMemoryGb < 0)) throw new Error('最低内存容量必须为非负数');
    for (const key of ['minCpuCores', 'minCpuPerGpu', 'minGpuPriceYuan', 'maxGpuPriceYuan']) {
      if (c[key] !== undefined && (!Number.isFinite(c[key]) || c[key] < 0)) throw new Error('CPU 核数和单卡价格必须为非负数');
    }
    const { min, max } = priceRange(c);
    if (max > 0 && min > max) throw new Error('单卡价格下限不能高于上限');
    if ([min, max].some(v => Math.abs(v * 1000 - Math.round(v * 1000)) > 1e-8)) throw new Error('价格最多保留三位小数');
    if (c.driver.mode === 'minimum' && compareVersion(c.driver.value, '0') === null) throw new Error('请等待驱动加载完成并选择最低版本');
    if (c.driver.mode === 'exact' && !c.driver.value.split(/[,，\s]+/).filter(Boolean).length) throw new Error('请等待驱动加载完成并选择指定版本');
    if (c.driver.mode === 'exact' && c.driver.value.split(/[,，\s]+/).filter(Boolean).some(v => compareVersion(v, '0') === null)) throw new Error('驱动版本请用数字和点，多版本用逗号分隔');
  }
  // 无需构建即可在 Node 中测试业务逻辑；浏览器执行从此处开始。
  if (typeof module === 'object' && module.exports) {
    module.exports = { VERSION, NAME, DEFAULT_SETTINGS, Api, ApiError, Engine, fresh, getKeeper, setKeeper, disableKeeper, keeperInfo,
      compareVersion, matchesMachine, sortMachines, createPayload,
      cloneSourceConfig, cloneTargetConfig, clonePayload, cloneDataReady, applyCloneFilters,
      groupRegions, regionalGpuOptions, availableDrivers, instanceDisplay, flattenImages, isGpuRunning, serverChanUrl, validateNew, canRemoveTask, removeTask, priceRange, matchesPrice }; return;
  }
  if (window.top !== window.self || document.getElementById('autodl-helper-host')) return;

  // 浏览器存储与通知
  function session() {
    try {
      const user = JSON.parse(localStorage.getItem('user') || '{}');
      const identity = user.uuid || user.id;
      return { token: localStorage.getItem('token'), account: identity ? `${identity}:${user.sub_name || ''}` : '',
        subUser: !!user.sub_name, appVersion: JSON.parse(localStorage.getItem('app_version') || '{}').version || '0.0.0' };
    } catch { return { token: null, account: '' }; }
  }
  const read = () => GM_getValue(KEY, fresh());
  let onState = () => {};
  async function update(fn) {
    return navigator.locks.request(`${KEY}-state`, async () => {
      const s = read(), result = fn(s); GM_setValue(KEY, s); onState(); return result;
    });
  }
  const api = new Api(session), engine = new Engine({ api, read, update });
  let audio;
  async function enableSound() {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    await audio.resume();
  }
  async function beep() {
    await enableSound();
    if (audio.state !== 'running') throw new Error('请点击“测试提醒”解锁提示音');
    for (const offset of [0, 0.25, 0.5]) {
      const o = audio.createOscillator(), gain = audio.createGain();
      o.type = 'sine'; o.frequency.value = 880; gain.gain.value = 0.08;
      o.connect(gain); gain.connect(audio.destination); o.start(audio.currentTime + offset); o.stop(audio.currentTime + offset + 0.15);
    }
  }
  function sendServer(key, title, desp) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({ method: 'POST', url: serverChanUrl(key), timeout: 15_000, anonymous: true,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        data: new URLSearchParams({ title, desp }).toString(),
        onload: res => { try { const data = JSON.parse(res.responseText);
          if (res.status >= 200 && res.status < 300 && (data.code === 0 || data.errno === 0)) resolve();
          else reject(new Error('Server酱未接受通知，请检查 SendKey 和额度'));
        } catch { reject(new Error('Server酱返回内容异常')); } },
        onerror: () => reject(new Error('Server酱网络异常')), ontimeout: () => reject(new Error('Server酱通知超时')) });
    });
  }
  async function dispatchEvents() {
    for (const event of read().events) {
      const settings = read().settings;
      const title = `AutoDL 抢卡成功：${event.taskName}`;
      const text = `实例 ${event.instanceUuid} 已进入 GPU 运行状态`;
      if (!event.desktop && settings.desktop) {
        try {
          GM_notification({ title, text, timeout: 10000 });
          await update(s => { const e = s.events.find(e => e.id === event.id); if (e) e.desktop = true; });
        } catch { /* 通知权限异常不影响声音、微信通知和其他任务。 */ }
      }
      if (!event.sound && settings.sound) {
        try { await beep(); await update(s => { const e = s.events.find(e => e.id === event.id); if (e) e.sound = true; }); }
        catch { /* 浏览器的自动播放限制不会影响抢卡；面板提醒用户解锁声音。 */ }
      }
      if (!event.server && settings.serverChan && settings.sendKey && event.nextAt <= Date.now()) {
        try {
          await sendServer(settings.sendKey, title, `${text}\n\n任务：${event.taskName}\n\n[查看实例](https://www.autodl.com/console/instance/list)`);
          await update(s => { const e = s.events.find(e => e.id === event.id); if (e) { e.server = true; e.error = ''; } });
        } catch (error) {
          await update(s => { const e = s.events.find(e => e.id === event.id); if (e) {
            e.serverAttempts++; e.nextAt = Date.now() + Math.min(3_600_000, 60_000 * 2 ** Math.min(e.serverAttempts, 6)); e.error = error.message;
          } });
        }
      }
    }
  }
  let runner = false, busy = false, loopTimer;
  async function loop() {
    if (busy) return;
    clearTimeout(loopTimer);
    busy = true;
    try {
      await navigator.locks.request(`${KEY}-runner`, { ifAvailable: true }, async lock => {
        runner = !!lock; renderTasks(); if (!lock) return;
        const login = session(), account = login.token && login.account, state = read();
        const runTasks = (state.nextCycleAt || 0) <= Date.now();
        const schedule = () => update(s => { s.nextCycleAt = Date.now() + s.settings.intervalSeconds * 1000; });
        if (runTasks) await schedule();
        await engine.tick(account, runTasks);
        if (runTasks) { await dispatchEvents(); await schedule(); }
      });
    } catch (error) { notice(error.message); }
    finally {
      busy = false;
      const state = read(), k = getKeeper(state, session().account);
      const interval = Math.max(MIN_INTERVAL_SECONDS, Number(state.settings.intervalSeconds) || DEFAULT_SETTINGS.intervalSeconds);
      const gpuWait = state.nextCycleAt > Date.now() ? state.nextCycleAt - Date.now() : interval * 1000;
      loopTimer = setTimeout(loop, k?.cycle || k?.enabled ? Math.min(gpuWait, 10_000) : gpuWait);
    }
  }

  // 界面
  const host = document.createElement('div'); host.id = 'autodl-helper-host';
  document.documentElement.appendChild(host);
  const root = host.attachShadow({ mode: 'open' });
  const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key === 'class') node.className = value;
      else if (key in node) node[key] = value;
      else node.setAttribute(key, value);
    }
    node.append(...children.filter(x => x != null)); return node;
  };
  const button = (text, fn, cls = '') => el('button', { type: 'button', onclick: fn, class: cls }, text);
  const input = (type, value, attrs = {}) => el('input', { type, value, ...attrs });
  const label = (text, field) => {
    field.setAttribute('aria-label', text);
    return el('label', {}, el('span', {}, text), field);
  };
  const section = (step, title, description, ...children) => el('section', { class: 'section' },
    el('h3', { class: 'section-title' }, ...(step ? [el('span', { class: 'step' }, String(step))] : []), title),
    description ? el('p', { class: 'muted' }, description) : null, ...children);
  const safeAction = fn => async () => { try { await fn(); } catch (error) { notice(error.message); } };
  const style = el('style', {}, `
    :host{all:initial;font:14px/1.6 system-ui,"Microsoft YaHei",sans-serif;color:#24334a}
    *{box-sizing:border-box}button,input,select{font:inherit}button{cursor:pointer;border:1px solid #d5dfeb;border-radius:7px;padding:5px 10px;background:#fff;color:#24334a}
    button:hover{background:#edf3fa}button:disabled{opacity:.5;cursor:wait}.primary{background:#225bd6;color:white;border-color:#225bd6}.primary:hover{background:#1949b4}.danger{color:#ba2c36}
    .launcher{position:fixed;right:22px;bottom:24px;z-index:2147483646;box-shadow:0 4px 20px #1233;padding:12px 18px}
    .panel{position:fixed;right:22px;bottom:80px;width:min(600px,calc(100vw - 24px));max-height:80vh;overflow:auto;background:#fff;border:1px solid #d5dfeb;border-radius:14px;box-shadow:0 14px 60px #10203940;z-index:2147483646;padding:18px}
    .head,.bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}.head strong{font-size:19px}.tabs{display:flex;gap:7px;flex-wrap:wrap;margin:14px 0}.selected{background:#e8efff;color:#225bd6}
    .muted{color:#61728c;font-size:12px;white-space:pre-line}.notice{background:#fff3d9;border-radius:7px;padding:8px;margin:10px 0;white-space:pre-wrap}
    .card{border:1px solid #e0e7f0;border-radius:10px;padding:12px;margin:10px 0;overflow-wrap:anywhere}.success{border-color:#8cca9f;background:#f2fcf5}
    label{display:flex;flex-direction:column;gap:4px;margin:10px 0}input,select{width:100%;border:1px solid #cdd8e6;border-radius:7px;padding:7px;background:white;color:#24334a}input[type=checkbox]{width:auto;margin:0 6px 0 0}
    .check{display:flex;flex-direction:row;align-items:center;margin:8px 0}.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}.picks{display:flex;gap:6px;flex-wrap:wrap;max-height:155px;overflow:auto}.ordered{margin:6px 0;display:flex;gap:6px;align-items:center}.ordered span{flex:1}.row{display:flex;align-items:center;gap:7px}.row input{flex:1}
    .status{font-size:12px;color:#225bd6}.log{font:12px/1.7 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}hr{border:0;border-top:1px solid #e2e9f2;margin:16px 0}[hidden]{display:none!important}
    .top{position:sticky;top:-18px;z-index:2;background:#fff;margin:-18px -18px 10px;padding:18px 18px 0;border-bottom:1px solid #e2e9f2}
    .section{background:#f5f8fc;border:1px solid #e1e8f2;border-radius:12px;padding:14px;margin:12px 0;min-width:0}
    .section-title{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:650;margin:0 0 7px}.step{display:inline-flex;align-items:center;justify-content:center;width:23px;height:23px;flex:none;border-radius:7px;background:#e4edff;color:#225bd6;font-size:12px}
    .section .picks{margin:10px 0}.section label:last-child{margin-bottom:0}.section .grid label{margin:6px 0}.section fieldset{border:0;padding:0;margin:0;min-width:0}.section fieldset:disabled{opacity:.6}.section .ordered{background:#fff;border-radius:7px;padding:4px 7px}.section .ordered button{padding:2px 8px}
    .section-title + .muted{margin:0 0 10px}.section-footer{border-top:1px solid #e1e8f2;padding-top:12px;margin-top:12px}.section-footer button{width:100%;padding:9px}.picker-title{color:#4d5f7a;font-size:12px}
    @media(max-width:520px){.grid{grid-template-columns:1fr;gap:0}.panel{right:12px;padding:14px}.top{top:-14px;margin:-14px -14px 10px;padding:14px 14px 0}}
    .instance-option{background:#fff;border:1px solid #e1e8f2;border-radius:9px;padding:10px;gap:4px}.instance-detail{display:flex;flex-direction:column;gap:3px;min-width:0}.instance-meta{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12px}.state-badge{border-radius:5px;padding:1px 7px;background:#edf1f6;color:#61728c}.state-running{background:#e5f6eb;color:#18723b}.state-shutdown{background:#fdebed;color:#b32939}.driver-choices{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:8px;margin:10px 0}.driver-choices label.check{display:flex;align-items:center;gap:8px;margin:0;padding:8px 10px;min-height:38px;background:#fff;border:1px solid #d5dfeb;border-radius:7px;font-variant-numeric:tabular-nums}.driver-choices input[type=checkbox]{flex:none;margin:0}.driver-choices label:has(input:checked){background:#e8efff;border-color:#a7bff5}
  `);
  const panel = el('section', { class: 'panel', hidden: true });
  const launcher = button('AutoDL 抢卡', () => { panel.hidden = !panel.hidden; renderTasks(); }, 'launcher primary');
  const noticeBox = el('div', { class: 'notice', hidden: true });
  function notice(text) { noticeBox.textContent = text; noticeBox.hidden = !text; }
  const statusLine = el('div', { class: 'muted' });
  const views = {}, tabs = el('nav', { class: 'tabs' });
  function show(name) {
    for (const [key, view] of Object.entries(views)) view.hidden = key !== name;
    for (const b of tabs.children) b.classList.toggle('selected', b.dataset.name === name);
    renderTasks();
    if (name === 'existing' || name === 'keeper') autoLoad('instances', loadInstances, 0);
    if (name === 'new' && !regionsLoaded) autoLoad('regions', loadRegions, 0);
  }
  for (const [name, title] of [['tasks', '任务'], ['existing', '抢开机'], ['new', '抢新实例'], ['keeper', '保活'], ['settings', '设置'], ['logs', '日志']]) {
    const b = button(title, () => show(name)); b.dataset.name = name; tabs.append(b);
    views[name] = el('div', { hidden: name !== 'tasks' });
  }
  panel.append(el('div', { class: 'top' },
    el('header', { class: 'head' }, el('strong', {}, `${NAME} v${VERSION}`), button('收起', () => { panel.hidden = true; })),
    el('div', { class: 'muted' }, '普通容器实例 · 按量计费 · 保持本页面打开'), statusLine, noticeBox, tabs), ...Object.values(views));
  root.append(style, panel, launcher);
  function renderTasks() {
    const s = read(), account = session().account;
    const current = s.tasks.filter(t => t.account === account);
    const count = current.filter(active).length;
    launcher.textContent = `AutoDL 抢卡 · ${count} 待完成`;
    statusLine.textContent = !session().token ? '等待登录；已保存的任务继续保留' :
      `${count} 个任务待完成 · ${runner ? '此页面执行监控' : '等待执行轮次 / 其他页面监控'} · ${s.settings.intervalSeconds} 秒间隔`;
    renderKeeper(s, account);
    views.tasks.replaceChildren(el('p', { class: 'muted' }, '两种模式独立完成。创建请求发出后，取消任务不会撤回请求或关闭实例。'));
    if (!current.length) views.tasks.append(el('p', {}, '还没有任务。选择“抢开机”或“抢新实例”开始。'));
    for (const t of current) {
      const card = el('article', { class: `card ${t.status === 'success' ? 'success' : ''}` });
      const actions = el('div', { class: 'bar' }, el('strong', {}, t.name));
      if (active(t)) actions.append(button('取消任务', safeAction(async () => {
        await update(s => { const task = s.tasks.find(x => x.id === t.id); if (active(task)) {
          task.status = 'cancelled'; task.message = task.intent ? '已取消，已发送创建请求请核对控制台' : '已由你取消';
        } });
      }), 'danger'));
      else {
        const remove = button('移除记录', safeAction(async () => { await update(s => removeTask(s, t.id)); }));
        remove.disabled = !canRemoveTask(t); actions.append(remove);
      }
      card.append(actions, el('div', { class: 'status' }, { active: '监控中', success: '已成功', cancelled: '已取消' }[t.status]),
        el('div', {}, t.message || '等待首次检查'));
      if (t.kind === 'new') card.append(el('div', { class: 'muted' },
        `${t.config.gpus.join(' → ')} · ${t.config.gpuCount} 卡 · ${t.config.regions.map(r => r.name).join(' → ')}${t.config.minMemoryGb ? ` · 内存≥${t.config.minMemoryGb}GB` : ''}\n镜像：${t.config.image.name}`));
      if (t.kind === 'new') card.append(el('div', { class: 'muted' },
        `实际额外扩容：${t.config.expandGb}GB · 主机可扩容≥${t.config.minExpandGb}GB` +
        `${t.config.minCpuCores ? ` · 实例 CPU≥${t.config.minCpuCores}核` : ''}${t.config.minCpuPerGpu ? ` · 每卡 CPU≥${t.config.minCpuPerGpu}核` : ''}`));
      if (t.kind === 'new') {
        const { min, max } = priceRange(t.config);
        if (min || max) card.append(el('div', { class: 'muted' }, `折后单卡价格：${min}–${max || '不限'}元/小时`));
      }
      if (t.quote) card.append(el('div', { class: 'muted' },
        `下单前报价：${yuan(t.quote.gpuHourlyMilli / t.config.gpuCount)}元/卡/小时 · GPU 合计${yuan(t.quote.gpuHourlyMilli)}元/小时 · 数据盘${yuan(t.quote.diskDailyMilli)}元/天`));
      if (t.kind === 'clone') card.append(el('div', { class: 'muted' }, `克隆源：${t.sourceUuid}\n系统盘＋数据盘 · 地区固定为源实例地区 · 原实例保留\n目标：${t.targetFilters ? `${t.targetFilters.gpus.join(' → ')} · ${t.targetFilters.gpuCount} 卡${t.targetFilters.minMemoryGb ? ` · 内存≥${t.targetFilters.minMemoryGb}GB` : ''}` : '沿用原型号和卡数'}`));
      if (t.instanceUuid) card.append(el('div', { class: 'muted' }, `实例：${t.instanceUuid}`));
      if (t.marker) card.append(el('div', { class: 'muted' }, `创建核对名称：${t.marker}`));
      if ((active(t) || t.status === 'cancelled') && t.intent && Date.now() - t.intent.at > 120_000) card.append(button(active(t) ? '已核对未创建，重新尝试' : '已核对未创建，结束核对', safeAction(async () => {
        if (!window.confirm(`请先到控制台核对不存在名称为 ${t.marker} 的实例和正在创建的实例。${active(t) ? '确认后重新发送创建请求？' : '确认后结束核对？不会重新下单。'}`)) return;
        await update(s => { const task = s.tasks.find(x => x.id === t.id); if (task && !task.instanceUuid && task.intent?.at === t.intent.at) {
          task.intent = null; task.nextAt = 0; task.message = active(task) ? '你已核对未创建，继续抢卡' : '已取消；你已核对未创建';
        } });
      })));
      const event = s.events.find(e => e.id === t.id);
      if (event?.error) card.append(el('div', { class: 'muted' }, `${event.error}；通知稍后重试`));
      views.tasks.append(card);
    }
    const foreign = s.tasks.filter(t => t.account !== account && active(t)).length;
    if (foreign) views.tasks.append(el('p', { class: 'muted' }, `其他账号有 ${foreign} 个待完成任务；切回对应账号后自动继续。`));
    views.logs.replaceChildren(...s.logs.map(l => el('div', { class: 'log' }, `${new Date(l.at).toLocaleString()} ${l.text}`)));
  }
  onState = renderTasks;
  GM_addValueChangeListener(KEY, () => renderTasks());

  const autoTimers = new Map();
  function cancelAuto(key) { clearTimeout(autoTimers.get(key)); autoTimers.delete(key); }
  function autoLoad(key, fn, delay = 200) {
    cancelAuto(key);
    autoTimers.set(key, setTimeout(async () => {
      autoTimers.delete(key);
      try { await fn(); } catch (error) {
        notice(error.message);
        if (error instanceof ApiError && session().token && error.code !== 'AccountChanged') autoLoad(key, fn, 10000);
      }
    }, delay));
  }
  let regionsLoaded = false, instancesGeneration = 0, instancesAccount = '', instanceRows = [];
  const instanceList = el('div'), selectedInstances = new Map();
  async function loadInstances() {
    const generation = ++instancesGeneration, account = session().account;
    const rows = await api.instances(account);
    if (generation !== instancesGeneration || account !== session().account) return;
    const previouslySelected = new Set(instancesAccount === account ? selectedInstances.keys() : []);
    instancesAccount = account; instanceRows = rows;
    if (!views.keeper.hidden) drawKeeperRows();
    instanceList.replaceChildren(); selectedInstances.clear();
    for (const r of rows) {
      if (previouslySelected.has(r.uuid)) selectedInstances.set(r.uuid, r);
      const cb = input('checkbox', '', { checked: previouslySelected.has(r.uuid), onchange: () => {
        if (cb.checked) selectedInstances.set(r.uuid, r); else selectedInstances.delete(r.uuid);
        refreshCloneEditor();
      } });
      const display = instanceDisplay(r);
      instanceList.append(el('label', { class: 'check instance-option' }, cb, el('span', { class: 'instance-detail' },
        el('strong', {}, r.name || r.uuid), el('span', { class: 'instance-meta' },
          el('span', { class: `state-badge state-${display.tone}` }, display.status),
          el('span', {}, `${display.gpu} · ${display.count} 卡`), display.mode ? el('span', { class: 'muted' }, display.mode) : null))));
    }
    if (!rows.length) instanceList.append(el('p', {}, '当前账号没有普通容器实例'));
    refreshCloneEditor();
  }
  const existingMode = el('select', {}, el('option', { value: 'existing' }, '原实例开机'),
    el('option', { value: 'clone' }, '克隆为新实例并开机（含数据盘）'));
  const clonePanel = el('div', { hidden: true });
  existingMode.addEventListener('change', () => refreshCloneEditor());
  views.existing.append(section(null, '选择已有实例', '可多选目标，每个实例都需要成功。',
    instanceList),
    section(null, '开始抢开机', '原实例开机：无卡模式会先关机。克隆模式：源实例先关机，在同地区其他主机创建按量计费实例，复制系统盘和数据盘；原实例保留。',
    label('开机方式', existingMode), clonePanel,
    button('启动所选实例抢卡', safeAction(async () => {
      if (!selectedInstances.size) throw new Error('请先选择实例');
      const account = session().account;
      if (!account) throw new Error('请先登录 AutoDL');
      const rows = [...selectedInstances.values()];
      if (instancesAccount !== account) throw new Error('账号已变化，请重新选择实例');
      const targetFilters = existingMode.value === 'clone' ? readCloneFilters() : null;
      await update(s => { for (const r of rows) {
        if (keeperBusy(getKeeper(s, account), r.uuid)) throw new Error('保活保护中，请先到保活页核对实例');
        if (s.tasks.some(t => t.account === account && active(t) && (t.sourceUuid || t.instanceUuid) === r.uuid)) continue;
        const id = uid(), cloning = existingMode.value === 'clone';
        s.tasks.push({ id, kind: existingMode.value, name: `${cloning ? '克隆：' : ''}${r.name || r.uuid}`, account,
          ...(cloning ? { sourceUuid: r.uuid, marker: `ADLH-${id}`, targetFilters } : { instanceUuid: r.uuid }),
          status: 'active', createdAt: Date.now(), message: cloning ? '等待克隆（含数据盘）' : '等待抢开机', nextAt: 0 });
      } });
      show('tasks'); loop();
    }), 'primary')));

  function orderedPicker(title, onChange = () => {}) {
    const selected = [], available = el('div', { class: 'picks' }), ordered = el('div'); let options = [];
    function render() {
      available.replaceChildren(...options.map(o => button(o.name, () => {
        const i = selected.findIndex(x => x.id === o.id);
        if (i >= 0) selected.splice(i, 1); else selected.push(o);
        render(); onChange();
      }, selected.some(x => x.id === o.id) ? 'selected' : '')));
      ordered.replaceChildren(...selected.map((o, i) => el('div', { class: 'ordered' }, el('span', {}, `${i + 1}. ${o.name}`),
        button('↑', () => { if (i > 0) { [selected[i - 1], selected[i]] = [selected[i], selected[i - 1]]; render(); } }),
        button('↓', () => { if (i < selected.length - 1) { [selected[i + 1], selected[i]] = [selected[i], selected[i + 1]]; render(); } }))));
    }
    return { node: el('div', {}, el('div', { class: 'picker-title' }, title), available, ordered), get: () => clone(selected),
      setOptions(list) {
        options = list;
        const refreshed = selected.map(s => list.find(o => o.id === s.id)).filter(Boolean);
        selected.splice(0, selected.length, ...refreshed); render(); onChange();
      } };
  }
  const gpuPicker = orderedPicker('可选 GPU 型号 · 多选，↑↓调整优先级', () => {
    resetImages('选择 GPU 后自动加载镜像'); resetDrivers(); refreshNewForm();
    if (gpuPicker.get().length) { autoLoad('drivers', loadDrivers); autoLoad('images', loadImages); }
  });
  const regionPicker = orderedPicker('可选地区 · 多选，↑↓调整地区优先级', () => {
    gpuQueryGeneration++; gpuPicker.setOptions([]);
    cancelAuto('gpus');
    gpuHint.textContent = regionPicker.get().length ? '正在加载所选地区的 GPU…' : '请先选择地区。';
    refreshNewForm();
    if (regionPicker.get().length) autoLoad('gpus', loadRegionGpus);
  });
  const taskName = input('text', '', { placeholder: '例如：训练任务 A' });
  const gpuCount = input('number', 1, { min: 1, step: 1 });
  const minMemory = input('number', 0, { min: 0, step: 'any' });
  const minCpu = input('number', 0, { min: 0, step: 'any' });
  const minCpuPerGpu = input('number', 0, { min: 0, step: 'any' });
  const minGpuPrice = input('number', 0, { min: 0, step: '0.001' });
  const maxGpuPrice = input('number', 0, { min: 0, step: '0.001' });
  const minExpand = input('number', 0, { min: 0, step: 1 });
  const expand = input('number', 0, { min: 0, step: 1 });
  const driverMode = el('select', {}, el('option', { value: 'any' }, '不限制'), el('option', { value: 'minimum' }, '最低版本'), el('option', { value: 'exact' }, '指定版本'));
  const driverValue = el('select', {}, el('option', { value: '' }, '先读取已有驱动版本'));
  const driverExact = el('div', { class: 'driver-choices', hidden: true });
  const driverHint = el('p', { class: 'muted' }, '选择 GPU 后读取已有驱动版本。');
  let driverVersions = [], driverQueryGeneration = 0;
  const exactVersions = new Set();
  function renderDriverOptions() {
    driverExact.replaceChildren(...driverVersions.map(v => {
      const cb = input('checkbox', '', { checked: exactVersions.has(v), onchange: () => {
        if (cb.checked) exactVersions.add(v); else exactVersions.delete(v);
      } });
      return el('label', { class: 'check' }, cb, v);
    }));
  }
  function resetDrivers() {
    cancelAuto('drivers');
    driverQueryGeneration++; driverVersions = []; exactVersions.clear();
    driverValue.replaceChildren(el('option', { value: '' }, '等待自动加载驱动版本')); renderDriverOptions();
    driverHint.textContent = '选择 GPU 后自动加载已有驱动版本。';
  }
  async function loadDrivers() {
    const gpus = gpuPicker.get(); if (!gpus.length) throw new Error('先选择 GPU 型号');
    const generation = ++driverQueryGeneration, account = session().account;
    driverHint.textContent = '正在加载主机显卡驱动…';
    try {
      const c = { gpus: gpus.map(g => g.name), regions: regionPicker.get(), gpuCount: 1 };
      const rows = await api.machines(c, account, true);
      if (generation !== driverQueryGeneration || account !== session().account) return;
      driverVersions = availableDrivers(rows.filter(r => c.gpus.includes(r.gpu_name) && c.regions.some(region => region.signs.includes(r.region_sign))));
      exactVersions.clear();
      driverValue.replaceChildren(el('option', { value: '' }, driverVersions.length ? '请选择最低驱动版本' : '没有可用的驱动版本'),
        ...driverVersions.map(v => el('option', { value: v }, v)));
      renderDriverOptions();
      driverHint.textContent = driverVersions.length ? `读取到 ${driverVersions.length} 个已有版本，包含当前无空闲卡主机的驱动。指定版本可多选。` : '未读到有效驱动版本，可保持“不限制”或稍后重试。';
    } catch (error) {
      if (generation !== driverQueryGeneration || account !== session().account) return;
      driverHint.textContent = '驱动读取失败，请重试。'; throw error;
    } finally { if (generation === driverQueryGeneration) refreshNewForm(); }
  }
  const imageType = el('select', {}, el('option', { value: 'base' }, '官方基础镜像'), el('option', { value: 'private' }, '我的私有镜像'));
  const imageSelect = el('select', {}, el('option', { value: '' }, '选择 GPU 后自动加载镜像'));
  let images = [], imageQueryGeneration = 0, gpuQueryGeneration = 0;
  const gpuHint = el('p', { class: 'muted' }, '请先选择地区。');
  function resetImages(text) {
    cancelAuto('images');
    imageQueryGeneration++; images = [];
    imageSelect.replaceChildren(el('option', { value: '' }, text));
  }
  imageType.addEventListener('change', () => { resetImages('正在自动加载镜像…'); refreshNewForm(); if (gpuPicker.get().length) autoLoad('images', loadImages); });
  imageSelect.addEventListener('change', () => refreshNewForm());
  async function loadRegions() {
    const account = session().account;
    const data = await api.call('/api/v1/region/list', undefined, account);
    if (account !== session().account) return;
    if (!Array.isArray(data)) throw new Error('地区列表结构发生变化');
    regionPicker.setOptions(groupRegions(data));
    regionsLoaded = true;
  }
  async function loadRegionGpus() {
    const regions = regionPicker.get(); if (!regions.length) throw new Error('请先选择地区');
    const generation = ++gpuQueryGeneration, account = session().account;
    gpuHint.textContent = '正在加载所选地区的 GPU 型号…';
    try {
      const [regional, catalog] = await Promise.all([
        api.call('/api/v1/machine/region/gpu_type', { region_sign_list: [...new Set(regions.flatMap(r => r.signs))] }, account),
        api.call('/api/v1/machine/gpu_type', undefined, account)
      ]);
      if (generation !== gpuQueryGeneration || account !== session().account) return;
      const options = regionalGpuOptions(regional, catalog);
      gpuPicker.setOptions(options);
      gpuHint.textContent = options.length ? `所选地区共有 ${options.length} 种 GPU 可选，暂时无空闲卡的型号也可以监控。` : '这些地区没有可选 GPU，请更换地区。';
    } catch (error) {
      if (generation !== gpuQueryGeneration || account !== session().account) return;
      gpuHint.textContent = 'GPU 读取失败，请重试。'; throw error;
    } finally { if (generation === gpuQueryGeneration) refreshNewForm(); }
  }
  async function loadImages() {
    const gpus = gpuPicker.get(); if (!gpus.length) throw new Error('先选择 GPU 型号');
    const architectures = new Set(gpus.map(g => `${g.chip_corp}/${g.cpu_arch}`));
    if (architectures.size !== 1) throw new Error('同一任务的 GPU 需使用相同芯片厂商和 CPU 架构，以匹配镜像');
    const generation = ++imageQueryGeneration, type = imageType.value;
    const body = { chip_corp: [gpus[0].chip_corp], cpu_arch: [gpus[0].cpu_arch] };
    const data = await api.call(type === 'base' ? '/api/v1/image/all' : '/api/v1/image/private/get', body, session().account);
    if (generation !== imageQueryGeneration || type !== imageType.value) return;
    if (!Array.isArray(data)) throw new Error('镜像列表结构发生变化');
    images = type === 'base' ? flattenImages(data) : data.map(i => ({ type: 'private', uuid: i.image_uuid,
      name: i.name || i.image_uuid, chip_corp: i.chip_corp, cpu_arch: i.cpu_arch, cuda: i.cuda_v }));
    images = images.map(i => ({ ...i, chip_corp: i.chip_corp || gpus[0].chip_corp, cpu_arch: i.cpu_arch || gpus[0].cpu_arch }));
    imageSelect.replaceChildren(el('option', { value: '' }, images.length ? '请选择镜像' : '没有可用镜像'),
      ...images.map(i => el('option', { value: i.uuid }, i.name)));
    refreshNewForm();
  }
  const minimumDriverField = label('最低驱动版本', driverValue);
  const filtersFields = el('fieldset', {}, el('div', { class: 'grid' }, label('每个实例 GPU 数量', gpuCount), label('实例最低内存（GB，0 不限制）', minMemory)),
    el('p', { class: 'muted' }, '内存按每张 GPU 分配的容量 × 所选卡数计算，筛选实例总内存。'),
    el('div', { class: 'grid' }, label('实例 CPU 至少（核，0 不限制）', minCpu), label('每卡 CPU 至少（核，0 不限制）', minCpuPerGpu)),
    el('div', { class: 'grid' }, label('折后单卡最低价（元/小时，0 不限制）', minGpuPrice), label('折后单卡最高价（元/小时，0 不限制）', maxGpuPrice)),
    el('p', { class: 'muted' }, '使用当前账号的平台报价，计入账号折扣；区间包含上下限，两端填同值即精确匹配。数据盘日费单列，不计入单卡价格。'),
    label('显卡驱动筛选', driverMode), driverHint, minimumDriverField, driverExact,
    el('div', { class: 'grid' }, label('主机可扩容容量至少（GB）', minExpand), label('实际额外扩容（GB，0 使用基础盘）', expand)));
  const imageFields = el('fieldset', {}, label('镜像来源', imageType), label('使用的镜像', imageSelect));
  const startNewButton = button('添加并启动新实例任务', safeAction(async () => {
      const image = images.find(i => i.uuid === imageSelect.value && i.type === imageType.value);
      const selectedGpus = gpuPicker.get();
      if (image && selectedGpus.some(g => g.chip_corp !== image.chip_corp || g.cpu_arch !== image.cpu_arch)) throw new Error('GPU 架构已更改，请重新读取镜像');
      const c = { gpus: selectedGpus.map(g => g.name), regions: regionPicker.get(), gpuCount: Number(gpuCount.value),
        driver: { mode: driverMode.value, value: driverMode.value === 'minimum' ? driverValue.value : driverMode.value === 'exact' ? [...exactVersions].join(',') : '' }, minExpandGb: Number(minExpand.value), expandGb: Number(expand.value), minMemoryGb: Number(minMemory.value),
        minCpuCores: Number(minCpu.value), minCpuPerGpu: Number(minCpuPerGpu.value), minGpuPriceYuan: Number(minGpuPrice.value), maxGpuPriceYuan: Number(maxGpuPrice.value), image };
      validateNew(c);
      const account = session().account; if (!account) throw new Error('请先登录 AutoDL');
      const id = uid();
      await update(s => { s.tasks.push({ id, marker: `ADLH-${id}`, kind: 'new', name: taskName.value.trim() || `新实例任务 ${s.tasks.length + 1}`,
        account, config: c, status: 'active', createdAt: Date.now(), nextAt: 0, message: '等待空闲 GPU' }); });
      show('tasks'); loop();
    }), 'primary');
  function refreshNewForm() {
    const hasGpu = gpuPicker.get().length > 0;
    filtersFields.disabled = !hasGpu; imageFields.disabled = !hasGpu;
    minimumDriverField.hidden = driverMode.value !== 'minimum'; driverExact.hidden = driverMode.value !== 'exact';
    driverValue.disabled = driverMode.value !== 'minimum' || !driverVersions.length;
    startNewButton.disabled = !hasGpu || !imageSelect.value;
  }
  driverMode.addEventListener('change', refreshNewForm);
  views.new.append(el('p', { class: 'muted' }, '每个任务创建一个实例，可添加多个独立任务。按步骤配置；抢卡时仍优先 GPU 型号，再按地区排序。'),
    section(1, '选择地区', '地区自动加载，选择需要监控的机房。', regionPicker.node),
    section(2, '选择 GPU', '只展示所选地区中存在的型号。', gpuHint, gpuPicker.node),
    section(3, '设置筛选条件', '选择 GPU 后，可设置卡数、内存、显卡驱动和磁盘容量。', filtersFields),
    section(4, '选择镜像', '支持官方基础镜像和自己的私有镜像。', imageFields),
    section(5, '创建监控任务', '配置完成后自动监控，抢到一个实例即完成此任务。', label('任务名称', taskName),
      el('div', { class: 'section-footer' }, startNewButton)));
  refreshNewForm();

  // 克隆目标与新实例使用相同筛选结构；地区和镜像固定由源实例提供。
  clonePanel.className = 'clone-filter-editor';
  let cloneScopeKey = '', cloneScopeGeneration = 0, cloneDriverGeneration = 0, cloneRegions = [], cloneScopeReady = false;
  const cloneScopeHint = el('p', { class: 'muted' }, '先选择源实例，自动加载其地区的 GPU。');
  const cloneDriverHint = el('p', { class: 'muted' }, '选择目标 GPU 后自动加载已有驱动。');
  const cloneCount = input('number', 1, { min: 1, step: 1 });
  const cloneMemory = input('number', 0, { min: 0, step: 'any' });
  const cloneMinExpand = input('number', 0, { min: 0, step: 1 });
  const cloneExpand = input('number', 0, { min: 0, step: 1 });
  const cloneDriverMode = el('select', {}, el('option', { value: 'any' }, '不限制'),
    el('option', { value: 'minimum' }, '最低版本'), el('option', { value: 'exact' }, '指定版本'));
  const cloneDriverMinimum = el('select', {}, el('option', { value: '' }, '选择 GPU 后自动加载'));
  const cloneDriverExact = el('div', { class: 'driver-choices', hidden: true });
  const cloneExactVersions = new Set();
  const cloneMinimumField = label('克隆最低驱动版本', cloneDriverMinimum);
  function updateCloneDriverMode() {
    cloneMinimumField.hidden = cloneDriverMode.value !== 'minimum';
    cloneDriverExact.hidden = cloneDriverMode.value !== 'exact';
  }
  cloneDriverMode.addEventListener('change', updateCloneDriverMode);
  const cloneGpuPicker = orderedPicker('目标 GPU · 多选，↑↓调整优先级', () => {
    cloneDriverGeneration++; cancelAuto('clone-drivers'); cloneExactVersions.clear();
    cloneDriverMinimum.replaceChildren(el('option', { value: '' }, '选择 GPU 后自动加载'));
    cloneDriverExact.replaceChildren();
    if (cloneGpuPicker.get().length) autoLoad('clone-drivers', loadCloneDrivers);
    cloneDriverHint.textContent = cloneGpuPicker.get().length ? '正在加载目标 GPU 的驱动…' : '选择目标 GPU 后自动加载已有驱动。';
  });
  async function loadCloneDrivers() {
    const gpus = cloneGpuPicker.get().map(g => g.name); if (!gpus.length || !cloneScopeReady) return;
    const generation = ++cloneDriverGeneration, account = session().account;
    const rows = await api.machines({ gpus, regions: cloneRegions, gpuCount: 1 }, account, true);
    if (generation !== cloneDriverGeneration || account !== session().account) return;
    const versions = availableDrivers(rows.filter(r => gpus.includes(r.gpu_name) && cloneRegions.some(region => region.signs.includes(r.region_sign))));
    cloneDriverMinimum.replaceChildren(el('option', { value: '' }, '请选择最低驱动版本'), ...versions.map(v => el('option', { value: v }, v)));
    cloneDriverExact.replaceChildren(...versions.map(v => el('label', { class: 'check' },
      input('checkbox', '', { onchange: e => { if (e.target.checked) cloneExactVersions.add(v); else cloneExactVersions.delete(v); } }), v)));
    cloneDriverHint.textContent = versions.length ? `已加载 ${versions.length} 个驱动版本，指定版本可多选。` : '暂无有效驱动版本，可选择“不限制”。';
  }
  function refreshCloneEditor() {
    clonePanel.hidden = existingMode.value !== 'clone';
    const rows = [...selectedInstances.values()];
    const key = clonePanel.hidden ? '' : `${session().account}|${rows.map(r => `${r.uuid}:${r.region_sign}`).sort().join('|')}`;
    if (key === cloneScopeKey) return;
    cloneScopeKey = key; cloneScopeGeneration++; cloneScopeReady = false;
    cancelAuto('clone-gpus'); cloneGpuPicker.setOptions([]); cloneRegions = [];
    if (clonePanel.hidden || !rows.length) { cloneScopeHint.textContent = '请先选择源实例，地区固定为源实例地区。'; return; }
    cloneScopeHint.textContent = '正在自动加载源实例地区的 GPU…';
    autoLoad('clone-gpus', loadCloneGpus);
  }
  async function loadCloneGpus() {
    const generation = cloneScopeGeneration, account = session().account, sources = [...selectedInstances.values()];
    if (!sources.length || clonePanel.hidden) return;
    const regions = groupRegions(await api.regions(account));
    const selected = sources.map(source => regions.find(r => r.signs.includes(source.region_sign)));
    if (selected.some(r => !r)) throw new Error('无法确定源实例地区，暂不允许克隆');
    const uniqueRegions = [...new Map(selected.map(r => [r.id, r])).values()];
    const [catalog, ...regional] = await Promise.all([api.call('/api/v1/machine/gpu_type', undefined, account),
      ...uniqueRegions.map(r => api.call('/api/v1/machine/region/gpu_type', { region_sign_list: r.signs }, account))]);
    if (generation !== cloneScopeGeneration || account !== session().account) return;
    const common = regional.map(rows => new Set(regionalGpuOptions(rows, catalog).map(g => g.id)));
    cloneRegions = uniqueRegions; cloneScopeReady = true;
    cloneGpuPicker.setOptions(catalog.filter(g => common.every(set => set.has(g.gpu_name))).map(g => ({ ...g, id: g.gpu_name, name: g.gpu_name })));
    cloneScopeHint.textContent = `地区固定：${uniqueRegions.map(r => r.name).join('、')}。${common.length > 1 ? '仅列出各源地区共同支持的卡型；每个任务在自己的源地区克隆。' : '可选择该地区的其他卡型，暂时无空闲卡的型号也能监控。'}`;
  }
  function readCloneFilters() {
    if (!cloneScopeReady) throw new Error('请等待克隆目标卡型加载完成');
    const c = { gpus: cloneGpuPicker.get().map(g => g.name), gpuCount: Number(cloneCount.value),
      driver: { mode: cloneDriverMode.value, value: cloneDriverMode.value === 'minimum' ? cloneDriverMinimum.value : cloneDriverMode.value === 'exact' ? [...cloneExactVersions].join(',') : '' },
      minExpandGb: Number(cloneMinExpand.value), expandGb: Number(cloneExpand.value), minMemoryGb: Number(cloneMemory.value) };
    validateNew({ ...c, regions: cloneRegions, image: { uuid: 'source-instance' } }); return c;
  }
  clonePanel.append(section(null, '克隆目标筛选', '可更换显卡和卡数；源实例地区及系统盘固定，不提供地区或镜像选择。',
    cloneScopeHint, cloneGpuPicker.node,
    el('div', { class: 'grid' }, label('克隆 GPU 数量', cloneCount), label('克隆实例最低内存（GB，0 不限制）', cloneMemory)),
    el('p', { class: 'muted' }, '按每张 GPU 分配的内存 × 目标卡数筛选实例总内存。'), label('克隆显卡驱动筛选', cloneDriverMode),
    cloneDriverHint, cloneMinimumField, cloneDriverExact,
    el('div', { class: 'grid' }, label('克隆主机可扩容容量至少（GB）', cloneMinExpand), label('克隆实际额外扩容（GB）', cloneExpand)),
    el('p', { class: 'muted' }, '始终复制系统盘和数据盘。若所选扩容小于完整复制所需容量，会自动提高目标盘容量。')));
  updateCloneDriverMode();

  // 勾选只保留在表单内。确认启用时才写入当前账号的计划。
  const keeperDays = input('number', 13, { min: 1, max: 13, step: 1 });
  const keeperRows = el('div'), keeperStatus = el('div', { role: 'status' });
  let keeperKey, keeperSelection = new Set();
  function drawKeeperRows() {
    keeperRows.replaceChildren();
    const s = read(), account = session().account, k = getKeeper(s, account);
    if (!account || instancesAccount !== account) {
      keeperRows.textContent = account ? '正在读取实例…' : '请先登录 AutoDL'; return;
    }
    for (const row of instanceRows.filter(r => ordinary(r.uuid))) {
      const { uuid } = row, { gpu, count } = instanceDisplay(row);
      const conflict = hasGpuTask(s, account, uuid, row.name);
      const cb = input('checkbox', '', { checked: keeperSelection.has(uuid),
        disabled: !!(k?.enabled || k?.cycle || k?.error || conflict),
        onchange: () => cb.checked ? keeperSelection.add(uuid) : keeperSelection.delete(uuid) });
      const { stoppedAt, due } = keeperInfo(row, Number(keeperDays.value));
      let timing = row.status === 'running' ? '运行中，跳过' : '非正常关机状态，跳过';
      if (row.status === 'shutdown') {
        timing = !stoppedAt || stoppedAt > Date.now() + CLOCK_SKEW ? '无法确认关机时间，跳过' :
          '已关机 ' + Math.max(0, Math.floor((Date.now() - stoppedAt) / DAY)) + ' 天' + (due ? ' · 达到保活条件' : '');
      }
      keeperRows.append(el('label', { class: 'check instance-option' }, cb,
        el('span', { class: 'instance-detail' }, el('strong', {}, row.name || uuid),
          el('span', { class: 'muted' }, gpu + ' × ' + count + ' · ' + (conflict ? '正在抢卡或克隆' : timing)))));
    }
    if (!keeperRows.childElementCount) keeperRows.textContent = '没有可选的普通容器实例';
  }
  const startKeeper = button('启用保活', safeAction(async () => {
    const account = session().account, days = Number(keeperDays.value);
    if (!account || account !== instancesAccount) throw new Error('账号已变化，请刷新列表');
    const uuids = instanceRows.map(r => r.uuid).filter(uuid => keeperSelection.has(uuid));
    if (!validDays(days)) throw new Error('连续关机天数须为 1 到 13 的整数');
    if (!uuids.length) throw new Error('请勾选要保活的普通容器实例');
    if (!window.confirm(`确认对选中的 ${uuids.length} 台实例启用自动保活？\n连续关机满 ${days} 天即可无卡开机并计费。确认运行至少 60 秒后复核关机。\n请勿同时使用其他保活任务。关闭页面或休眠可能导致持续计费。`)) return;
    await update(s => {
      if (account !== session().account) throw new Error('账号已变化，未启用保活');
      if (instanceRows.some(r => uuids.includes(r.uuid) && hasGpuTask(s, account, r.uuid, r.name)))
        throw new Error('所选实例正在抢卡或克隆，不能同时保活');
      setKeeper(s, account, uuids, days);
    });
    notice(''); loop();
  }), 'primary');
  const stopKeeper = button('停止保活', safeAction(async () => {
    const account = session().account;
    await update(s => disableKeeper(s, account));
    notice('');
  }), 'danger');
  const resetKeeper = button('已核对，解除保护', safeAction(async () => {
    const account = session().account, current = getKeeper(read(), account);
    if (!current?.error || !window.confirm('请在控制台核对实例状态、费用以及未完成的抢卡任务。解除保护后，冲突任务可能恢复执行。确认继续？')) return;
    await update(s => {
      const k = getKeeper(s, account);
      if (k?.id === current.id && k.error) { k.error = false; k.message = '已手动核对，保活仍为停用状态'; }
    });
  }), 'danger');
  views.keeper.className = 'keeper-view';
  views.keeper.append(
    section(null, '无卡保活', '仅处理勾选的普通容器。启用后尽快检查，空闲时每小时检查一次。达到天数后逐台无卡开机，确认运行至少 60 秒后复核关机。',
      keeperStatus, label('连续关机天数', keeperDays),
      el('p', { class: 'muted' }, '普通容器建议 13 天。潮汐算力仅保留 7 天，请设为更短的时间，例如 5 天。')),
    el('div', { class: 'bar' }, el('strong', {}, '选择保活实例'), button('刷新列表', safeAction(loadInstances))),
    keeperRows,
    el('p', { class: 'notice' }, '无卡开机会计费。请保持登录、页面打开且电脑唤醒，勿同时使用云端保活。停止保活后，已开始的本轮仍会继续核实并关机。'),
    el('div', { class: 'bar' }, startKeeper, stopKeeper, resetKeeper));
  keeperDays.addEventListener('input', drawKeeperRows);
  function renderKeeper(s, account) {
    const k = getKeeper(s, account);
    const status = k?.error ? '需核对' : k?.enabled ? '已启用' : k?.cycle ? '正在收尾' : '未启用';
    if (k?.enabled || k?.cycle || k?.error) {
      statusLine.textContent += ' · 保活' + status;
      launcher.textContent += ' · 保活' + status;
    }
    const key = JSON.stringify([account, k?.id, k?.enabled, k?.cycle?.phase, k?.error]);
    if (key !== keeperKey) {
      keeperKey = key;
      keeperDays.value = k?.days ?? 13;
      keeperSelection = new Set(k?.uuids || []);
      keeperDays.disabled = !!(k?.enabled || k?.cycle || k?.error);
      startKeeper.hidden = keeperDays.disabled; stopKeeper.hidden = !k?.enabled; resetKeeper.hidden = !k?.error;
      if (!views.keeper.hidden) {
        drawKeeperRows();
        if (k?.cycle?.phase === 'holding' || k?.lastSuccessAt || k?.error) autoLoad('instances', loadInstances, 0);
      }
    }
    keeperStatus.className = k?.error ? 'notice danger' : 'status';
    keeperStatus.textContent = [status, k?.message, k?.lastSuccessAt && '最近完成 ' + new Date(k.lastSuccessAt).toLocaleString(),
      k?.enabled && !k.cycle && k.nextAt > 0 && '下次检查 ' + new Date(k.nextAt).toLocaleString()].filter(Boolean).join(' · ');
  }

  const settings = read().settings;
  const interval = input('number', settings.intervalSeconds, { min: MIN_INTERVAL_SECONDS, step: 1 });
  const sound = input('checkbox', '', { checked: settings.sound });
  const desktop = input('checkbox', '', { checked: settings.desktop });
  const server = input('checkbox', '', { checked: settings.serverChan });
  const sendKey = input('password', settings.sendKey, { placeholder: '可选，填写 Server酱 SendKey', autocomplete: 'off' });
  views.settings.append(section(null, '监控频率', '所有任务共用一个检查间隔。', label('全局检查间隔（秒，最小 5，默认 10）', interval)),
    section(null, '本地提醒', '首次点击“测试提醒”解锁声音；浏览器可能限制后台定时器和声音。',
      el('label', { class: 'check' }, sound, '提示音'), el('label', { class: 'check' }, desktop, '浏览器桌面通知')),
    section(null, '微信通知 · 可选', 'SendKey 只保存在本机油猴存储中。请到 Server酱后台绑定微信推送渠道。',
      el('label', { class: 'check' }, server, '启用 Server酱微信通知（可选）'), label('Server酱 SendKey', sendKey)),
    el('div', { class: 'bar' },
    button('保存设置', safeAction(async () => {
      const n = Number(interval.value); if (!Number.isInteger(n) || n < MIN_INTERVAL_SECONDS) throw new Error(`检查间隔应为至少 ${MIN_INTERVAL_SECONDS} 秒的整数`);
      if (server.checked) serverChanUrl(sendKey.value.trim());
      await update(s => { s.settings = { intervalSeconds: n, sound: sound.checked, desktop: desktop.checked,
        serverChan: server.checked, sendKey: sendKey.value.trim() }; }); notice('设置已保存');
    }), 'primary'), button('测试提醒', safeAction(async () => {
      if (sound.checked) await beep();
      if (desktop.checked) GM_notification({ title: NAME, text: '测试提醒：通知已启用', timeout: 8000 });
      if (server.checked) await sendServer(sendKey.value.trim(), `${NAME}测试`, 'Server酱可选通知已连接');
      notice('测试提醒已发送');
    }))));
  show('tasks'); loop();
  if (session().token) { autoLoad('regions', loadRegions, 0); autoLoad('instances', loadInstances, 0); }
})();
