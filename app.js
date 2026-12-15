'use strict';
/* =============================================================
   Supply Chain AI Simulator — mobile-first shell + mock runtime.
   JSDoc contracts mirror the future Python/pydantic backend models.
   ============================================================= */

/**
 * @typedef {Record<string, number>} InventoryMap
 * @typedef {{city:string,x:number,y:number}} GeoLocation
 * @typedef {{id:string,location:GeoLocation,inventory_map:InventoryMap}} Warehouse
 * @typedef {'idle'|'loading'|'en_route'|'delivering'|'maintenance'} VehicleStatus
 * @typedef {{id:string,status:VehicleStatus,capacity:number,current_location:string,cargo:InventoryMap,destination?:string,distance?:number}} Vehicle
 * @typedef {'low'|'normal'|'high'|'critical'} Priority
 * @typedef {'pending'|'assigned'|'in_transit'|'delivered'|'cancelled'} OrderStatus
 * @typedef {{id:string,client_id:string,items:InventoryMap,priority:Priority,deadline:number,status:OrderStatus,destination?:string,vehicle_id?:string}} Order
 * @typedef {{tick_counter:number,budget:number,active_orders:Order[],fleet:Vehicle[],warehouses:Warehouse[]}} WorldState
 * @typedef {{ok:boolean,stub:boolean,message:string}} ToolResult
 */

const FALLBACK = {
  simulation:{tick_interval_ms:1000,starting_budget:250000,currency:'USD',max_orders:12},
  warehouses:[
    {id:'WH-NORTH',location:{city:'Seattle',x:0.22,y:0.16},inventory_map:{electronics:120,food:240,steel:80}},
    {id:'WH-SOUTH',location:{city:'Austin',x:0.48,y:0.82},inventory_map:{electronics:60,food:180,steel:160}}
  ],
  vehicles:[
    {id:'V-01',status:'idle',capacity:40,current_location:'WH-NORTH',cargo:{}},
    {id:'V-02',status:'idle',capacity:60,current_location:'WH-SOUTH',cargo:{}}
  ],
  orders:[
    {id:'ORD-1001',client_id:'CL-88',items:{electronics:12},priority:'high',deadline:14,status:'pending',destination:'WH-SOUTH'},
    {id:'ORD-1002',client_id:'CL-42',items:{food:30},priority:'normal',deadline:22,status:'assigned',destination:'WH-NORTH'}
  ],
  clients:[{id:'CL-88',name:'Northwind Retail'},{id:'CL-42',name:'Bluebird Foods'}],
  agent_tools:[
    {name:'check_inventory',args:{warehouse_id:'WH-NORTH',sku:'electronics'}},
    {name:'order_from_supplier',args:{sku:'steel',quantity:50,supplier:'SUP-ATLAS'}},
    {name:'dispatch_vehicle',args:{vehicle_id:'V-01',order_id:'ORD-1001'}},
    {name:'notify_client',args:{client_id:'CL-88',message:'Shipment dispatched'}},
    {name:'query_db',args:{table:'orders',filter:{status:'pending'}}}
  ],
  api:{base_url:'/api',websocket:'/ws',endpoints:[
    {method:'GET',path:'/api/state',description:'Current WorldState snapshot'},
    {method:'GET',path:'/api/orders',description:'List active orders'},
    {method:'GET',path:'/api/warehouses',description:'List warehouses and inventory'},
    {method:'POST',path:'/api/sim/start',description:'Start the tick loop'},
    {method:'POST',path:'/api/sim/pause',description:'Pause the tick loop'},
    {method:'POST',path:'/api/sim/step',description:'Advance exactly one tick'},
    {method:'POST',path:'/api/sim/reset',description:'Reset to the initial world'}
  ]}
};

const $ = (id) => document.getElementById(id);
const clone = (v) => JSON.parse(JSON.stringify(v));
const sum = (o) => Object.values(o || {}).reduce((a, b) => a + b, 0);
const money = (n) => '$' + Math.round(n).toLocaleString('en-US');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

const TABS = ['overview', 'warehouses', 'orders', 'fleet', 'tools', 'api'];

const state = {
  source: null,
  world: null,
  running: false,
  view: 'cards',
  tab: 'overview',
  interval: 1000,
  acc: 0,
  last: 0,
  events: [],
  socket: null,
  apiRefreshes: 0
};

const TEMPLATES = [
  {client_id:'CL-88',items:{electronics:8},priority:'normal',destination:'WH-WEST'},
  {client_id:'CL-42',items:{food:24},priority:'low',destination:'WH-NORTH'},
  {client_id:'CL-07',items:{steel:15},priority:'high',destination:'WH-EAST'},
  {client_id:'CL-88',items:{electronics:6,food:10},priority:'critical',destination:'WH-SOUTH'}
];

/* ---------------- data loading ---------------- */
async function loadData() {
  try {
    const res = await fetch('./data.json', {cache:'no-store'});
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!data || !Array.isArray(data.warehouses)) throw new Error('malformed data.json');
    return data;
  } catch (err) {
    console.warn('data.json unavailable — using built-in fallback.', err);
    return clone(FALLBACK);
  }
}

/* ---------------- world state ---------------- */
/** @returns {WorldState} */
function buildWorld(src) {
  return {
    tick_counter: 0,
    budget: src.simulation?.starting_budget ?? 250000,
    active_orders: clone(src.orders || []),
    fleet: clone(src.vehicles || []),
    warehouses: clone(src.warehouses || [])
  };
}

const orderValue = (o) => sum(o.items) * 45;

function logEvent(msg) {
  state.events.unshift({tick: state.world.tick_counter, msg});
  state.events = state.events.slice(0, 12);
}

function assignOrders(w) {
  for (const o of w.active_orders) {
    if (o.status !== 'pending') continue;
    const need = sum(o.items);
    const v = w.fleet.find((x) => x.status === 'idle' && x.capacity >= need);
    if (!v) continue;
    const wh = w.warehouses.find((x) => Object.entries(o.items).every(([sku, q]) => (x.inventory_map[sku] || 0) >= q));
    if (!wh) continue;
    for (const [sku, q] of Object.entries(o.items)) wh.inventory_map[sku] -= q;
    v.cargo = {...o.items};
    v.status = 'loading';
    v.destination = o.destination || w.warehouses[0].id;
    v.distance = 3 + Math.floor(Math.random() * 3);
    o.vehicle_id = v.id;
    o.status = 'assigned';
    logEvent(`${v.id} assigned to ${o.id}`);
  }
}

function spawnOrder(w) {
  const t = TEMPLATES[Math.floor(Math.random() * TEMPLATES.length)];
  const id = `ORD-${1000 + w.active_orders.length + Math.floor(Math.random() * 90)}`;
  w.active_orders.push({
    id, client_id: t.client_id, items: {...t.items}, priority: t.priority,
    deadline: 18 + Math.floor(Math.random() * 14), status: 'pending', destination: t.destination
  });
  logEvent(`${id} received from ${t.client_id}`);
}

function simulateTick() {
  const w = state.world;
  w.tick_counter += 1;
  w.budget -= 20 * w.fleet.length;

  for (const v of w.fleet) {
    if (v.status === 'loading') {
      v.status = 'en_route';
      const o = w.active_orders.find((x) => x.vehicle_id === v.id && x.status === 'assigned');
      if (o) o.status = 'in_transit';
      logEvent(`${v.id} departed ${v.current_location} → ${v.destination}`);
    } else if (v.status === 'en_route') {
      v.distance = Math.max(0, (v.distance || 1) - 1);
      if (v.distance === 0) {
        v.current_location = v.destination || v.current_location;
        v.status = 'idle';
        v.cargo = {};
        for (const o of w.active_orders) {
          if (o.status === 'in_transit' && o.vehicle_id === v.id) {
            o.status = 'delivered';
            w.budget += orderValue(o);
            logEvent(`${o.id} delivered to ${o.destination}`);
          }
        }
      }
    }
  }

  for (const o of w.active_orders) {
    if (o.status === 'pending' || o.status === 'assigned' || o.status === 'in_transit') {
      o.deadline -= 1;
      if (o.deadline <= 0) {
        o.status = 'cancelled';
        w.budget -= 750;
        logEvent(`${o.id} missed its deadline`);
      }
    }
  }

  assignOrders(w);

  const max = state.source.simulation?.max_orders || 12;
  const live = w.active_orders.filter((o) => o.status !== 'delivered' && o.status !== 'cancelled').length;
  if (w.tick_counter % 6 === 0 && live < max) spawnOrder(w);
}

/* ---------------- agent tool stubs ---------------- */
/**
 * Inspect stock levels across the warehouse network.
 * @param {{warehouse_id?:string, sku?:string}} args
 * @returns {Promise<ToolResult & {inventory:InventoryMap, warehouses:string[]}>}
 */
async function check_inventory(args = {}) {
  const rows = state.world.warehouses.filter((wh) => !args.warehouse_id || wh.id === args.warehouse_id);
  const inventory = {};
  for (const wh of rows) {
    for (const [sku, q] of Object.entries(wh.inventory_map)) {
      if (!args.sku || sku === args.sku) inventory[`${wh.id}:${sku}`] = q;
    }
  }
  return {ok:true, stub:true, message:'Mock inventory lookup', inventory, warehouses:rows.map((r) => r.id)};
}

/**
 * Queue a replenishment purchase order with a supplier.
 * @param {{sku:string, quantity:number, supplier:string}} args
 * @returns {Promise<ToolResult & {purchase_order_id:string, eta_ticks:number}>}
 */
async function order_from_supplier(args = {}) {
  return {
    ok:true, stub:true, message:'Mock supplier order queued',
    purchase_order_id:`PO-${1000 + Math.floor(Math.random() * 9000)}`,
    eta_ticks:5, sku:args.sku, quantity:args.quantity, supplier:args.supplier
  };
}

/**
 * Assign a vehicle to an order and estimate arrival.
 * @param {{vehicle_id:string, order_id:string}} args
 * @returns {Promise<ToolResult & {vehicle_id:string, order_id:string, eta_ticks:number}>}
 */
async function dispatch_vehicle(args = {}) {
  const v = state.world.fleet.find((x) => x.id === args.vehicle_id);
  return {
    ok:!!v, stub:true, message:v ? 'Mock dispatch accepted' : 'Unknown vehicle',
    vehicle_id:args.vehicle_id, order_id:args.order_id, eta_ticks:v ? 4 : 0
  };
}

/**
 * Send a client-facing notification.
 * @param {{client_id:string, message:string}} args
 * @returns {Promise<ToolResult & {channel:string, delivered_at:string}>}
 */
async function notify_client(args = {}) {
  return {
    ok:true, stub:true, message:'Mock notification queued', channel:'websocket',
    client_id:args.client_id, delivered_at:`tick ${state.world.tick_counter}`
  };
}

/**
 * Query the operational database.
 * @param {{table:string, filter?:Record<string, unknown>}} args
 * @returns {Promise<ToolResult & {table:string, count:number, rows:unknown[]}>}
 */
async function query_db(args = {}) {
  const table = args.table || 'orders';
  const w = state.world;
  const rows = table === 'warehouses' ? w.warehouses : table === 'fleet' ? w.fleet : w.active_orders;
  const filtered = args.filter
    ? rows.filter((r) => Object.entries(args.filter).every(([k, v]) => r[k] === v))
    : rows;
  return {ok:true, stub:true, message:'Mock query', table, count:filtered.length, rows:filtered};
}

const TOOLS = {
  check_inventory:{sig:'check_inventory(warehouse_id?: string, sku?: string) → Promise<InventoryResult>',fn:check_inventory,args:{warehouse_id:'WH-NORTH',sku:'electronics'}},
  order_from_supplier:{sig:'order_from_supplier(sku: string, quantity: number, supplier: string) → Promise<PurchaseOrder>',fn:order_from_supplier,args:{sku:'steel',quantity:50,supplier:'SUP-ATLAS'}},
  dispatch_vehicle:{sig:'dispatch_vehicle(vehicle_id: string, order_id: string) → Promise<DispatchPlan>',fn:dispatch_vehicle,args:{vehicle_id:'V-01',order_id:'ORD-1001'}},
  notify_client:{sig:'notify_client(client_id: string, message: string) → Promise<NotificationReceipt>',fn:notify_client,args:{client_id:'CL-88',message:'Shipment dispatched'}},
  query_db:{sig:'query_db(table: string, filter?: object) → Promise<QueryResult>',fn:query_db,args:{table:'orders',filter:{status:'pending'}}}
};

/* ---------------- mock REST + WebSocket ---------------- */
const MockApi = {
  /** @param {string} method @param {string} path */
  async request(method, path) {
    await new Promise((r) => setTimeout(r, 70));
    const route = `${method} ${path}`;
    switch (route) {
      case 'GET /api/state': return {ok:true, status:200, data:clone(state.world)};
      case 'GET /api/orders': return {ok:true, status:200, data:clone(state.world.active_orders)};
      case 'GET /api/warehouses': return {ok:true, status:200, data:clone(state.world.warehouses)};
      case 'POST /api/sim/start': start(); return {ok:true, status:200, data:{running:true}};
      case 'POST /api/sim/pause': pause(); return {ok:true, status:200, data:{running:false}};
      case 'POST /api/sim/step': step(); return {ok:true, status:200, data:{tick:state.world.tick_counter}};
      case 'POST /api/sim/reset': reset(); return {ok:true, status:200, data:{tick:0}};
      default: return {ok:false, status:404, error:`No mock route for ${route}`};
    }
  }
};

class MockSocket {
  constructor(url) { this.url = url; this.readyState = 0; this.onopen = null; this.onmessage = null; this.onclose = null; }
  connect() {
    setTimeout(() => { this.readyState = 1; if (this.onopen) this.onopen({type:'open'}); }, 120);
  }
  send(data) { if (this.readyState === 1 && this.onmessage) this.onmessage({data:JSON.stringify({type:'ack', payload:data})}); }
  emit(payload) { if (this.readyState === 1 && this.onmessage) this.onmessage({data:JSON.stringify(payload)}); }
  close() { this.readyState = 3; if (this.onclose) this.onclose({type:'close'}); }
}

/* ---------------- rendering ---------------- */
const TONE = {pending:'warn',assigned:'info',in_transit:'info',delivered:'ok',cancelled:'danger',
  idle:'muted',loading:'warn',en_route:'info',delivering:'info',maintenance:'danger',
  low:'muted',normal:'info',high:'warn',critical:'danger'};

function renderHud() {
  const w = state.world;
  const live = w.active_orders.filter((o) => o.status !== 'delivered' && o.status !== 'cancelled').length;
  $('hud-tick').textContent = w.tick_counter;
  $('hud-budget').textContent = money(w.budget);
  $('hud-orders').textContent = live;
  $('hud-fleet').textContent = `${w.fleet.filter((v) => v.status !== 'maintenance').length}/${w.fleet.length}`;
}

function renderMap() {
  const w = state.world;
  $('map-tag').textContent = `${w.warehouses.length} nodes · ${w.fleet.length} vehicles`;
  $('map').innerHTML = `<div class="map-grid"></div>` + w.warehouses.map((wh) => {
    const v = w.fleet.find((x) => x.current_location === wh.id);
    return `<div class="map-node" style="left:${(wh.location.x * 100).toFixed(1)}%;top:${(wh.location.y * 100).toFixed(1)}%">
      <span class="map-dot"></span><span class="map-label">${esc(wh.id)}</span>
      ${v ? `<span class="map-veh">${esc(v.id)}</span>` : ''}</div>`;
  }).join('');
}

function renderWarehouses() {
  const w = state.world;
  $('wh-count').textContent = `${w.warehouses.length} sites`;
  const body = $('warehouses-body');
  if (state.view === 'json') {
    body.innerHTML = `<pre class="code">${esc(JSON.stringify(w.warehouses, null, 2))}</pre>`;
    return;
  }
  body.innerHTML = `<div class="list">${w.warehouses.map((wh) => `
    <div class="row"><div class="row-main">
      <div class="row-title">${esc(wh.id)} · ${esc(wh.location.city)}</div>
      <div class="row-sub">${sum(wh.inventory_map)} units on hand</div>
      <div class="chips">${Object.entries(wh.inventory_map).map(([s, q]) => `<span class="chip">${esc(s)} <b>${q}</b></span>`).join('')}</div>
    </div><span class="badge" data-tone="info">${Object.keys(wh.inventory_map).length} SKUs</span></div>`).join('')}</div>`;
}

function renderOrders() {
  const w = state.world;
  $('ord-count').textContent = `${w.active_orders.length} total`;
  const body = $('orders-body');
  if (state.view === 'json') {
    body.innerHTML = `<pre class="code">${esc(JSON.stringify(w.active_orders, null, 2))}</pre>`;
    return;
  }
  body.innerHTML = `<div class="list">${w.active_orders.map((o) => `
    <div class="row"><div class="row-main">
      <div class="row-title">${esc(o.id)} · ${esc(o.client_id)}</div>
      <div class="row-sub">${esc(o.destination || '—')} · deadline in ${o.deadline} ticks</div>
      <div class="chips">${Object.entries(o.items).map(([s, q]) => `<span class="chip">${esc(s)} <b>${q}</b></span>`).join('')}</div>
    </div><div style="display:flex;flex-direction:column;gap:4px;align-items:flex-end">
      <span class="badge" data-tone="${TONE[o.priority] || 'muted'}">${esc(o.priority)}</span>
      <span class="badge" data-tone="${TONE[o.status] || 'muted'}">${esc(o.status.replace('_', ' '))}</span>
    </div></div>`).join('')}</div>`;
}

function renderFleet() {
  const w = state.world;
  $('fleet-count').textContent = `${w.fleet.length} units`;
  const body = $('fleet-body');
  if (state.view === 'json') {
    body.innerHTML = `<pre class="code">${esc(JSON.stringify(w.fleet, null, 2))}</pre>`;
    return;
  }
  body.innerHTML = `<div class="list">${w.fleet.map((v) => {
    const load = sum(v.cargo);
    const pct = Math.min(100, Math.round((load / (v.capacity || 1)) * 100));
    return `<div class="row"><div class="row-main">
      <div class="row-title">${esc(v.id)} · ${esc(v.current_location)}</div>
      <div class="row-sub">${esc(v.destination ? '→ ' + v.destination : 'awaiting dispatch')} · ${load}/${v.capacity} capacity</div>
      <div class="bar"><span style="width:${pct}%"></span></div>
    </div><span class="badge" data-tone="${TONE[v.status] || 'muted'}">${esc(v.status.replace('_', ' '))}</span></div>`;
  }).join('')}</div>`;
}

function renderStats() {
  const w = state.world;
  const delivered = w.active_orders.filter((o) => o.status === 'delivered').length;
  const cancelled = w.active_orders.filter((o) => o.status === 'cancelled').length;
  const busy = w.fleet.filter((v) => v.status !== 'idle').length;
  const util = w.fleet.length ? Math.round((busy / w.fleet.length) * 100) : 0;
  const stock = w.warehouses.reduce((a, wh) => a + sum(wh.inventory_map), 0);
  const rows = [
    ['Delivered', delivered], ['Cancelled', cancelled], ['Fleet utilisation', util + '%'],
    ['Units in stock', stock], ['Tick rate', state.interval + 'ms']
  ];
  $('stats-list').innerHTML = rows.map(([k, v]) => `<li><span>${esc(k)}</span><b>${esc(String(v))}</b></li>`).join('');
}

function renderLog() {
  $('event-log').innerHTML = state.events.length
    ? state.events.map((e) => `<li><span>t${e.tick}</span> ${esc(e.msg)}</li>`).join('')
    : '<li>No events yet — press Start or Step.</li>';
}

/* Static panels are rendered once so their buttons are never detached
   from the DOM while the simulation loop is running. */
function renderTools() {
  $('tools-body').innerHTML = Object.entries(TOOLS).map(([name, t]) => `
    <div class="tool">
      <div class="tool-head"><span class="tool-name">${esc(name)}()</span>
        <button type="button" class="mini" data-tool="${esc(name)}">Run stub</button></div>
      <div class="tool-sig">${esc(t.sig)}</div>
      <div class="tool-sig">args: ${esc(JSON.stringify(t.args))}</div>
    </div>`).join('');
}

function renderApi() {
  const api = state.source.api || FALLBACK.api;
  const rows = api.endpoints.map((e) => `
    <div class="endpoint" data-endpoint-row="${esc(e.method)} ${esc(e.path)}">
      <span class="method" data-m="${esc(e.method)}">${esc(e.method)}</span>
      <span class="path">${esc(e.path)}</span>
      <button type="button" class="mini" data-endpoint="${esc(e.path)}" data-method="${esc(e.method)}">Send</button>
    </div>`).join('');
  $('api-body').innerHTML = rows + `<div class="endpoint" data-ws-row="1"><span class="method" data-m="WS">WS</span>
      <span class="path">${esc(api.websocket)}</span><span class="tag" data-ws="1">mock</span></div>`;
}

function renderAll() {
  renderHud(); renderMap(); renderWarehouses(); renderOrders();
  renderFleet(); renderStats(); renderLog();
  $('view-hint').textContent = state.running
    ? `Running · tick every ${state.interval}ms`
    : `Paused · tick ${state.world.tick_counter}`;
}

function renderStatic() {
  renderTools();
  renderApi();
}

/* ---------------- controls ---------------- */
function syncControls() {
  $('btn-start').disabled = state.running;
  $('btn-pause').disabled = !state.running;
}

function start() {
  if (state.running) return;
  state.running = true; state.acc = 0; state.last = performance.now();
  syncControls(); renderAll(); toast('Simulation running');
}
function pause() {
  if (!state.running) return;
  state.running = false; syncControls(); renderAll(); toast('Simulation paused');
}
function step() {
  simulateTick(); renderAll(); pushSocket(); toast(`Advanced to tick ${state.world.tick_counter}`);
}
function reset() {
  state.world = buildWorld(state.source);
  state.events = []; state.running = false; state.acc = 0;
  syncControls(); renderAll(); pushSocket();
}
function pushSocket() { if (state.socket) state.socket.emit({type:'state', data:clone(state.world)}); }

/* ---------------- navigation ---------------- */
function syncHash(tab) {
  const hash = '#' + tab;
  if (location.hash === hash) return;
  try {
    history.replaceState(null, '', hash);
  } catch (err) {
    location.hash = hash;
  }
}

/**
 * Select a tab panel. Keeps the URL hash in sync so navigation is
 * observable (and deep-linkable) even when the panel content is static.
 * @param {string} tab
 * @param {{fromHash?:boolean}} [opts]
 */
function selectTab(tab, opts = {}) {
  if (!TABS.includes(tab)) return;
  state.tab = tab;
  document.querySelectorAll('.tab').forEach((t) => {
    const on = t.dataset.tab === tab;
    t.classList.toggle('is-active', on);
    t.setAttribute('aria-selected', String(on));
  });
  document.querySelectorAll('.panel').forEach((p) => { p.hidden = p.id !== `panel-${tab}`; });
  if (!opts.fromHash) syncHash(tab);
}

function setView(view) {
  state.view = view;
  document.querySelectorAll('.seg').forEach((s) => s.classList.toggle('is-active', s.dataset.view === view));
  renderWarehouses(); renderOrders(); renderFleet();
}

let toastTimer = null;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

function setConn(mode, label) {
  $('conn-pill').dataset.state = mode;
  $('conn-label').textContent = label;
}

/* ---------------- API contract surface ---------------- */
/**
 * Re-emit the mock REST/WebSocket contract into the response pane.
 * Always produces a fresh payload so the screen visibly reacts.
 */
function refreshApiContract() {
  const api = state.source.api || FALLBACK.api;
  state.apiRefreshes += 1;
  const summary = {
    ok: true,
    stub: true,
    message: 'Mock REST / WebSocket contract',
    refreshed_at: new Date().toISOString(),
    refresh_count: state.apiRefreshes,
    base_url: api.base_url || '/api',
    websocket: api.websocket || '/ws',
    endpoints: api.endpoints.map((e) => ({method: e.method, path: e.path, description: e.description}))
  };
  $('api-log').textContent = JSON.stringify(summary, null, 2);
  const card = $('api-card');
  if (card) card.classList.add('is-refreshed');
  toast('API contract refreshed');
}

/* ---------------- events ---------------- */
function bindUI() {
  $('btn-start').addEventListener('click', start);
  $('btn-pause').addEventListener('click', pause);
  $('btn-step').addEventListener('click', step);
  $('btn-reset').addEventListener('click', () => { reset(); toast('World reset'); });
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => selectTab(t.dataset.tab)));
  document.querySelectorAll('.seg').forEach((s) => s.addEventListener('click', () => setView(s.dataset.view)));

  $('tools-body').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-tool]');
    if (!btn) return;
    const tool = TOOLS[btn.dataset.tool];
    if (!tool) return;
    const res = await tool.fn(tool.args);
    $('tool-log').textContent = JSON.stringify(res, null, 2);
    toast(`${btn.dataset.tool} stub executed`);
  });

  $('api-body').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-endpoint]');
    if (!btn) return;
    const res = await MockApi.request(btn.dataset.method, btn.dataset.endpoint);
    $('api-log').textContent = JSON.stringify(res, null, 2);
    $('api-body').querySelectorAll('[data-endpoint-row]').forEach((row) => row.removeAttribute('data-last'));
    const row = btn.closest('[data-endpoint-row]');
    if (row) row.setAttribute('data-last', '1');
    toast(`${btn.dataset.method} ${btn.dataset.endpoint} → ${res.status}`);
  });

  /* The REST / WebSocket contract card is an interactive surface:
     clicking it selects the API screen and refreshes the contract so the
     UI always advances instead of leaving a dead click target. */
  const apiCard = $('api-card');
  if (apiCard) {
    apiCard.addEventListener('click', (e) => {
      if (e.target.closest('[data-endpoint]')) return;
      selectTab('api');
      refreshApiContract();
    });
  }

  /* Card headers act as lightweight section controls (visible focus state). */
  document.querySelectorAll('.panel').forEach((panel) => {
    const tab = panel.id.replace(/^panel-/, '');
    panel.querySelectorAll('.card-head').forEach((head) => {
      head.addEventListener('click', (e) => {
        if (e.target.closest('[data-endpoint]')) return;
        head.classList.toggle('is-focused');
        selectTab(tab);
      });
    });
  });

  window.addEventListener('hashchange', () => {
    const t = location.hash.replace(/^#/, '');
    if (TABS.includes(t) && t !== state.tab) selectTab(t, {fromHash: true});
  });

  document.addEventListener('keydown', (e) => {
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (e.code === 'Space' && !/^(BUTTON|INPUT|TEXTAREA|SELECT)$/.test(tag)) {
      e.preventDefault();
      state.running ? pause() : start();
    }
  });
}

/* ---------------- loop ---------------- */
function frame(ts) {
  if (!state.last) state.last = ts;
  const dt = ts - state.last;
  state.last = ts;
  if (state.running) {
    state.acc += dt;
    if (state.acc >= state.interval) {
      state.acc = 0;
      simulateTick();
      renderAll();
      pushSocket();
    }
  }
  requestAnimationFrame(frame);
}

async function init() {
  const data = await loadData();
  state.source = data;
  state.interval = data.simulation?.tick_interval_ms || 1000;
  state.world = buildWorld(data);
  bindUI();
  syncControls();
  renderStatic();
  renderAll();

  const initial = location.hash.replace(/^#/, '');
  selectTab(TABS.includes(initial) ? initial : 'overview');

  const sock = new MockSocket((data.api && data.api.websocket) || '/ws');
  sock.onopen = () => setConn('live', 'Mock WS live');
  sock.onclose = () => setConn('offline', 'Mock WS closed');
  sock.onmessage = () => {};
  sock.connect();
  state.socket = sock;

  requestAnimationFrame(frame);
}

document.addEventListener('DOMContentLoaded', init);