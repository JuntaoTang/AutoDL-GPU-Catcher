'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Api, ApiError, Engine, fresh, getKeeper, setKeeper, disableKeeper, keeperInfo } = require('../autodl-helper.user.js');

const DAY = 86_400_000, HOUR = 3_600_000, NOW = Date.parse('2026-02-18T00:00:00+08:00');
const iso = time => new Date(time).toISOString();
const stopped = (uuid = 'a', days = 13) => ({ uuid, status: 'shutdown', stopped_at: iso(NOW - days * DAY) });
const running = (uuid = 'a', time = NOW) => ({
  uuid, status: 'running', start_mode: 'non_gpu', started_at: iso(time), status_at: iso(time)
});
const start = uuid => ['on', uuid, 'owner', 'non_gpu'];
const stop = uuid => ['off', uuid, 'owner'];
const conflicts = [{ kind: 'existing', instanceUuid: 'a' }, { kind: 'clone', sourceUuid: 'a' }];

// 每次轮询都由一个新 Engine 从存储快照恢复，不依赖页面内计时器或真实网络。
function fixture(rows = [stopped()]) {
  let state = fresh(), time = NOW;
  const writes = [], reads = [];
  const read = () => structuredClone(state);
  const update = async fn => {
    const next = read(), result = fn(next);
    state = next;
    return result;
  };
  const write = async (...args) => {
    writes.push(args);
    await f.onWrite?.();
    if (f.fail === args[0]) throw new ApiError('超时', 'NetworkError', true);
  };
  const api = {
    async instances(account) {
      reads.push(account);
      await f.onRead?.(reads.length);
      return structuredClone(rows);
    },
    powerOn: (...args) => write('on', ...args),
    powerOff: (...args) => write('off', ...args)
  };
  const f = {
    rows, writes, reads, read, update,
    addTask: task => update(s => s.tasks.push({ ...task, id: 'later', marker: 'ADLH-later', account: 'owner', status: 'active' })),
    enable: (ids = ['a'], days = 13) => setKeeper(state, 'owner', ids, days),
    disable: () => disableKeeper(state, 'owner'),
    keeper: () => getKeeper(read(), 'owner'),
    async tick(elapsed = 0, account = 'owner') {
      time += elapsed;
      const previous = writes.length;
      await new Engine({ api, read, update, now: () => time }).tick(account);
      assert.ok(writes.length - previous <= 1, '同一轮只能提交一次保活电源操作');
    },
    async begin(ids) {
      f.enable(ids);
      await f.tick();
      rows[0] = running();
      await f.tick(10_000);
      assert.deepEqual(writes, [start('a')]);
    }
  };
  return f;
}

test('旧版存储默认不保活，切换账号及停用后不查询也不开机', async () => {
  const f = fixture();
  await f.update(s => { delete s.keepers; });
  assert.equal(f.keeper(), undefined);
  await f.tick();
  f.enable();
  await f.tick(0, 'another');
  await f.tick(0, '');
  f.disable();
  await f.tick();
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.writes, []);
});

test('启用保活要求有效账号、非空目标和 1 到 13 的整数天数', () => {
  const s = fresh();
  for (const days of [0, 14, 1.5, '13', NaN, true]) assert.throws(() => setKeeper(s, 'owner', ['a'], days));
  for (const ids of [null, [], [''], ['a', null], ['pro-a']]) assert.throws(() => setKeeper(s, 'owner', ids, 1));
  assert.throws(() => setKeeper(s, '', ['a'], 13));
  assert.equal(getKeeper(s, 'owner'), undefined);
  setKeeper(s, 'owner', ['a'], 1);
  assert.equal(getKeeper(s, 'owner').enabled, true);
});

test('仅正常关机的普通容器可到期，按较新的关机时间判断，兼容北京时间和可空时间', () => {
  const row = { ...stopped('a', 14), status_at: { Valid: true, Time: '2026-02-05T00:00:00' } };
  const due = keeperInfo(row, 13, NOW);
  assert.equal(due.stoppedAt, NOW - 13 * DAY);
  assert.equal(due.due, true);
  assert.equal(keeperInfo(row, 13, NOW - 1).due, false);
  assert.equal(keeperInfo({ ...row, stopped_at: iso(NOW - DAY) }, 13, NOW).due, false);
  for (const status of ['running', 'starting', 'shutdown_by_running_error', 'shutdown_by_starting_error']) {
    assert.equal(keeperInfo({ ...row, status }, 13, NOW).due, false);
  }
  assert.equal(keeperInfo(stopped('pro-a'), 13, NOW).due, false);
  for (const stopped_at of [undefined, 'bad', '0001-01-01T00:00:00Z', '2025-02-29T09:00:00Z',
    '2025-11-31T19:25:30+08:00', '2025-01-02T25:00:00', { Valid: false, Time: row.stopped_at }, iso(NOW + DAY)]) {
    assert.equal(keeperInfo({ ...stopped(), stopped_at }, 13, NOW).due, false);
  }
});

test('普通开机和保活使用同一接口，只有保活带无卡参数', async () => {
  const requests = [];
  const api = new Api(() => ({ account: 'owner', token: 'mock' }), async (url, options) => {
    requests.push([url, JSON.parse(options.body)]);
    return { ok: true, json: async () => ({ code: 'Success' }) };
  });
  await api.powerOn('a', 'owner');
  await api.powerOn('b', 'owner', 'non_gpu');
  assert.deepEqual(requests, [
    ['/api/v1/instance/power_on', { instance_uuid: 'a' }],
    ['/api/v1/instance/power_on', { instance_uuid: 'b', payload: 'non_gpu' }]
  ]);
});

test('同账号正在抢卡的目标或克隆源不能启用保活，其他账号不受影响', () => {
  for (const task of conflicts) {
    const s = fresh();
    s.tasks.push({ ...task, account: 'owner', status: 'active' });
    assert.throws(() => setKeeper(s, 'owner', ['a'], 13));
    setKeeper(s, 'other', ['a'], 13);
    assert.equal(getKeeper(s, 'other').enabled, true);
  }
});

test('保活到期时若已有冲突任务，暂停操作且保留计划', async () => {
  for (const task of conflicts) {
    const f = fixture();
    f.enable();
    await f.addTask(task);
    await f.tick();
    await f.tick(HOUR);
    assert.deepEqual(f.writes, []);
    assert.equal(f.keeper().enabled, true);
    assert.equal(f.read().tasks[0].status, 'active');
  }
});

test('已进入保活的实例不被后来出现的抢开机或克隆任务提前关闭', async () => {
  for (const task of conflicts) {
    const f = fixture();
    await f.begin();
    await f.addTask(task);
    await f.tick(10_000);
    assert.deepEqual(f.writes, [start('a')]);
    assert.equal(f.read().tasks[0].status, 'active');
    assert.match(f.read().tasks[0].message, /保活/);
  }
});

test('新建任务通过名称认领保活实例后仍需检查冲突，不能提前关机', async () => {
  const f = fixture();
  await f.begin();
  f.rows[0].name = 'ADLH-later';
  await f.addTask({ kind: 'new' });
  await f.tick(10_000);
  assert.equal(f.read().tasks[0].instanceUuid, 'a');
  assert.deepEqual(f.writes, [start('a')]);
});

test('保活期间被切换到 GPU 后，即使保活出错停用也不能将实例交给克隆任务关机', async () => {
  const f = fixture();
  await f.begin();
  f.rows[0] = { ...running(), start_mode: 'gpu' };
  await f.addTask({ kind: 'clone', sourceUuid: 'a' });
  await f.tick(60_000);
  await f.tick(HOUR);
  assert.equal(f.keeper().enabled, false);
  assert.deepEqual(f.writes, [start('a')]);
});

test('未到期时不按抢卡频率重复扫描，满一小时后重新检查', async () => {
  const f = fixture([{ ...stopped(), stopped_at: iso(NOW - DAY + HOUR) }]);
  f.enable(['a'], 1);
  await f.tick();
  await f.tick(HOUR - 1);
  assert.deepEqual(f.reads, ['owner']);
  assert.deepEqual(f.writes, []);
  await f.tick(1);
  assert.deepEqual(f.writes, [start('a')]);
});

test('其他实例已无卡运行时暂缓，无论是否被勾选都不接管它', async () => {
  for (const ids of [['a'], ['a', 'busy']]) {
    const f = fixture([stopped(), running('busy')]);
    f.enable(ids);
    await f.tick();
    assert.deepEqual(f.writes, []);
    assert.equal(f.keeper().enabled, true);
  }
});

test('提交前重新读取状态，期间被手动开机、关机时间变更或停用均不再开机', async () => {
  for (const change of [f => { f.rows[0] = running(); }, f => { f.rows[0] = stopped('a', 14); }, f => f.disable()]) {
    const f = fixture();
    f.enable();
    f.onRead = n => { if (n === 2) change(f); };
    await f.tick();
    assert.equal(f.reads.length, 2);
    assert.deepEqual(f.writes, []);
  }
});

test('只处理勾选实例，最早关机者优先，确认无卡运行满 60 秒并核实关机后才处理下一台', async () => {
  const f = fixture([stopped(), stopped('b', 14), stopped('unselected', 15)]);
  f.enable(['a', 'b']);
  await f.tick();
  assert.equal(f.keeper().cycle.uuid, 'b');
  assert.deepEqual(f.writes, [start('b')]);
  f.rows[1] = running('b', NOW + 20_000);
  await f.tick(20_000);
  await f.tick(59_999);
  assert.deepEqual(f.writes, [start('b')]);
  await f.tick(1);
  await f.tick(10_000);
  assert.deepEqual(f.writes, [start('b'), stop('b')]);
  f.rows[1] = { ...stopped('b'), stopped_at: iso(NOW + 90_000) };
  await f.tick(10_000);
  await f.tick(10_000);
  assert.deepEqual(f.writes, [start('b'), stop('b'), start('a')]);
  assert.equal(f.read().events.length, 0, '保活成功不能误报为 GPU 抢卡成功');
});

test('停用只结束本轮，账号切换时不得替其他账号关机', async () => {
  const f = fixture();
  await f.begin();
  f.disable();
  await f.tick(30_000);
  await f.tick(30_000, 'another');
  assert.deepEqual(f.writes, [start('a')]);
  await f.tick();
  f.rows[0] = { ...stopped(), stopped_at: iso(NOW + 70_000) };
  await f.tick(10_000);
  await f.tick(14 * DAY);
  assert.deepEqual(f.writes, [start('a'), stop('a')]);
});

test('无卡模式丢失、切换 GPU、启动时间改变或实例消失时不关机', async () => {
  for (const row of [null, { ...running(), start_mode: undefined }, { ...running(), start_mode: 'gpu' },
    { ...running(), started_at: iso(NOW + 20_000) }, running('a', NOW + 30_000)]) {
    const f = fixture();
    await f.begin();
    if (row) f.rows[0] = row;
    else f.rows.pop();
    await f.tick(60_000);
    await f.tick(HOUR);
    assert.deepEqual(f.writes, [start('a')]);
    assert.equal(f.keeper().enabled, false);
    assert.match(f.keeper().message, /核对/);
  }
});

test('不能认领本轮请求前已存在的无卡会话，也不能认领缺少启动时间的会话', async () => {
  for (const row of [running('a', NOW - HOUR), { uuid: 'a', status: 'running', start_mode: 'non_gpu' }]) {
    const f = fixture();
    f.enable();
    await f.tick();
    f.rows[0] = row;
    await f.tick(10_000);
    await f.tick(60_000);
    assert.deepEqual(f.writes, [start('a')]);
  }
});

test('开机后先读到新的关机记录，随后用户手动无卡开机，保活不能关掉该会话', async () => {
  const f = fixture();
  f.enable();
  await f.tick();
  f.rows[0] = { ...stopped(), stopped_at: iso(NOW + 5_000) };
  await f.tick(10_000);
  f.rows[0] = running('a', NOW + 15_000);
  await f.tick(10_000);
  await f.tick(60_000);
  assert.deepEqual(f.writes, [start('a')]);
});

test('开关机请求网络结果不明，或已受理但状态超时，刷新后都不重复发送', async () => {
  for (const action of ['on', 'off']) for (const fail of [false, true]) {
    const f = fixture();
    if (fail) f.fail = action;
    if (action === 'off') {
      await f.begin();
      await f.tick(60_000);
    } else {
      f.enable();
      await f.tick();
    }
    if (fail) assert.equal(f.keeper().enabled, false, '写入结果不明应立即停用');
    for (const elapsed of [10_000, 180_000, HOUR]) await f.tick(elapsed);
    assert.deepEqual(f.writes, action === 'on' ? [start('a')] : [start('a'), stop('a')]);
    assert.equal(f.keeper().enabled, false);
    assert.match(f.keeper().message, /核对/);
  }
});

test('开机请求仍未返回时刷新，不重复提交也不接管手动无卡会话', async () => {
  const f = fixture();
  f.enable();
  f.onWrite = async () => {
    f.onWrite = null;
    f.rows[0] = running('a', NOW + 5_000);
    await f.tick(10_000);
    await f.tick(60_000);
  };
  await f.tick();
  assert.deepEqual(f.writes, [start('a')]);
});

test('无卡开机网络超时后实际已运行，刷新不重发，也不擅自关机或允许抢卡接管', async () => {
  const f = fixture();
  f.enable();
  f.fail = 'on';
  await f.tick();
  assert.equal(f.keeper().enabled, false);
  f.rows[0] = running();
  await f.addTask({ kind: 'existing', instanceUuid: 'a' });
  await f.tick(10_000);
  await f.tick(HOUR);
  assert.deepEqual(f.writes, [start('a')]);
});

test('未确认关机时间更新前不能开始第二台或重启第一台', async () => {
  const f = fixture([stopped('a', 14), stopped('b')]);
  await f.begin(['a', 'b']);
  await f.tick(60_000);
  f.rows[0] = stopped('a', 14);
  for (const elapsed of [10_000, 180_000, HOUR]) await f.tick(elapsed);
  assert.deepEqual(f.writes, [start('a'), stop('a')]);
  assert.equal(f.keeper().enabled, false);
});

test('保活读请求发生临时故障，重试前重新核验会话，电源请求仅一次', async () => {
  for (const changed of [false, true]) {
    const f = fixture();
    await f.begin();
    let errors = 2;
    f.onRead = () => { if (errors-- > 0) throw new ApiError('读取超时', 'NetworkError', true); };
    await f.tick(60_000);
    await f.tick(10_000);
    assert.equal(f.keeper().enabled, true);
    if (changed) f.rows[0] = running('a', NOW + 80_000);
    await f.tick(10_000);
    assert.deepEqual(f.writes, changed ? [start('a')] : [start('a'), stop('a')]);
  }
});

test('读取连续三次失败或凭据失效时停止保活并保留保护', async () => {
  for (const [code, attempts] of [['HTTP502', 3], ['AuthorizeFailed', 1]]) {
    const f = fixture();
    f.enable();
    f.onRead = () => { throw new ApiError('无法读取', code); };
    for (let n = 0; n < 5; n++) await f.tick(10_000);
    assert.equal(f.reads.length, attempts);
    assert.deepEqual(f.writes, []);
    assert.equal(f.keeper().enabled, false);
    assert.throws(() => f.enable(), /核对/);
  }
});
