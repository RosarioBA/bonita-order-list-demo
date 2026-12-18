(function(){
  "use strict";

  /* ============================= DATA ============================= */

  // Bonita's stores, staff, Firebase project and item list live in
  // settings.js and catalog.js -- see those files.
  var SETTINGS = window.ORDER_LIST_SETTINGS;
  function defaultStores(){
    return SETTINGS.stores.map(function(s){ return { id:s.id, name:s.name, icon:s.icon }; });
  }
  function defaultStaff(){ return SETTINGS.staff(); }
  var CYCLES = {
    sun:{ day:0, label:"Sun" }, mon:{ day:1, label:"Mon" }, tue:{ day:2, label:"Tue" },
    wed:{ day:3, label:"Wed" }, thu:{ day:4, label:"Thu" }, fri:{ day:5, label:"Fri" }, sat:{ day:6, label:"Sat" }
  };
  // Populated from saved config at boot (see loadConfig/boot) -- these two
  // start as plain defaults so nothing breaks if boot() hasn't run yet,
  // same spirit as `catalog` being rebuilt fresh from defaultCatalog().
  var STORES = defaultStores();
  var STAFF = defaultStaff();

  // The catalog is never saved as one big snapshot anymore -- it's always
  // rebuilt fresh from defaultCatalog() every load, with the user's own
  // edits layered on top from these two small, append-friendly stores.
  // That means a future catalog data fix (new items, corrected names,
  // resolved suppliers) reaches everyone automatically, while a person's
  // own field edits and fridge-walk reordering survive it, since neither
  // is a frozen copy of the old default data.
  var CATALOG_OVERRIDES_KEY = "bonita_ol_catalog_overrides_v1"; // itemId -> { field: value }
  var CATALOG_ORDER_KEY = "bonita_ol_catalog_order_v1"; // "store|supplier" -> [itemId, ...]
  var CATALOG_DELETED_KEY = "bonita_ol_catalog_deleted_v1"; // [itemId, ...] -- manually deleted from Item Catalog
  var CATALOG_ADDED_KEY = "bonita_ol_catalog_added_v1"; // [itemObject, ...] -- manually added from Item Catalog
  var CONFIG_KEY = "bonita_ol_config_v1"; // { storeNames: {id: name}, staff: {id: [names]} }
  var SESSION_KEY_PREFIX = "bonita_ol_session_v1_";
  var SUBMISSIONS_KEY = "bonita_ol_submissions_v1";
  var LOCAL_SUBMISSIONS_KEPT = 20; // see submit -- keeps the per-device backup under Firestore's 1 MiB doc limit
  var LOCAL_WRITE_MARKER_KEY = "bonita_ol_last_write_at_v1"; // when THIS device last wrote locally -- guards the private-backup restore below from clobbering newer unsynced progress with an older cloud snapshot
  var APP_STATE_KEY = "bonita_ol_appstate_v1";

  function defaultCatalog(){ return window.ORDER_LIST_DEFAULT_CATALOG(); }

  /* ============================= STORAGE ============================= */

  function readJSON(key, fallback){
    try{
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    }catch(e){ return fallback; }
  }
  function writeJSON(key, value){
    try{ localStorage.setItem(key, JSON.stringify(value)); }catch(e){}
    try{ localStorage.setItem(LOCAL_WRITE_MARKER_KEY, String(Date.now())); }catch(e){}
    scheduleCloudSync();
  }

  /* ============================= CLOUD BACKUP (Firebase) =============================
     localStorage stays the fast, synchronous source of truth for every read/write in
     the app (nothing else changes) - this layer just mirrors the whole bonita_ol_*
     slice of localStorage up to Firestore under the current anonymous user, and
     restores it on a fresh browser/device. If Firebase isn't configured yet, or the
     network's unavailable, the app works exactly as before (local-only). */

  var FIREBASE_CONFIG = SETTINGS.firebase;

  var cloudReady = false;
  var cloudUid = null;
  var cloudSyncTimer = null;
  var catalogSyncTimer = null;

  function isFirebaseConfigured(){
    return typeof firebase !== "undefined" && FIREBASE_CONFIG.apiKey !== "REPLACE_ME";
  }

  function allLocalKeys(){
    var keys = [];
    for(var i=0;i<localStorage.length;i++){
      var k = localStorage.key(i);
      if(k && k.indexOf("bonita_ol_") === 0) keys.push(k);
    }
    return keys;
  }

  function setCloudStatus(s){
    var el = document.querySelector("[data-role=cloud-status]");
    if(el) el.textContent = s === "synced" ? "☁ Saved" : s === "connecting" ? "☁ Saving…" : s === "error" ? "⚠ Not saved to cloud" : "";
  }

  // Debounced so a burst of edits (typing, etc.) becomes one write, not one per keystroke.
  function scheduleCloudSync(){
    if(!cloudReady) return;
    clearTimeout(cloudSyncTimer);
    cloudSyncTimer = setTimeout(pushToCloud, 800);
  }

  function pushToCloud(){
    if(!cloudReady || !cloudUid) return;
    var blob = {};
    allLocalKeys().forEach(function(k){ blob[k] = localStorage.getItem(k); });
    setCloudStatus("connecting");
    firebase.firestore().collection("users").doc(cloudUid).set({ data: blob, updatedAt: Date.now() })
      .then(function(){ setCloudStatus("synced"); })
      .catch(function(){ setCloudStatus("error"); });
  }

  // Catalog overrides/order are the one thing that's shared across every
  // device, not private per-device like the rest of this backup -- the
  // point of editing the catalog is that everyone sees the same result.
  function scheduleCatalogSync(){
    if(!cloudReady) return;
    clearTimeout(catalogSyncTimer);
    catalogSyncTimer = setTimeout(pushSharedCatalog, 800);
  }

  function pushSharedCatalog(){
    if(!cloudReady) return;
    var payload = {
      overrides: readJSON(CATALOG_OVERRIDES_KEY, {}),
      order: readJSON(CATALOG_ORDER_KEY, {}),
      deleted: readJSON(CATALOG_DELETED_KEY, []),
      added: readJSON(CATALOG_ADDED_KEY, []),
      config: readJSON(CONFIG_KEY, {}),
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    firebase.firestore().collection("shared_catalog").doc("current").set(payload).catch(function(){});
  }

  // Runs once at startup, before the first render: try to restore a previous save
  // for this anonymous user into localStorage, then let the app boot normally.
  function initCloudSync(onDone){
    if(!isFirebaseConfigured()){ onDone(); return; }
    try{
      firebase.initializeApp(FIREBASE_CONFIG);
      var timedOut = false;
      var timer = setTimeout(function(){ timedOut = true; onDone(); }, 4000);

      firebase.auth().signInAnonymously().then(function(cred){
        cloudUid = cred.user.uid;
        return firebase.firestore().collection("users").doc(cloudUid).get();
      }).then(function(doc){
        if(doc && doc.exists){
          var docData = doc.data();
          var cloudUpdatedAt = docData.updatedAt || 0;
          var localWriteAt = parseInt(localStorage.getItem(LOCAL_WRITE_MARKER_KEY), 10) || 0;
          // Real incident: this restore used to run unconditionally on every
          // boot, so a reload that happened before the last edit's debounced
          // backup finished (e.g. iOS backgrounding/killing the tab and
          // silently reloading it) would pull an OLDER cloud snapshot and
          // silently revert fresher unsynced local progress. Only restore
          // when the cloud copy isn't older than this device's own last
          // write -- localWriteAt is 0 on a genuinely fresh device/browser,
          // so that case still restores normally.
          if(localWriteAt <= cloudUpdatedAt){
            var blob = docData.data || {};
            Object.keys(blob).forEach(function(k){ localStorage.setItem(k, blob[k]); });
          }
        }
        // Catalog overrides/order are shared, not part of this device's own
        // backup -- pull the current shared state in too, overwriting
        // whatever this device had locally. The shared copy is always the
        // source of truth for catalog edits.
        return firebase.firestore().collection("shared_catalog").doc("current").get();
      }).then(function(sharedDoc){
        if(sharedDoc && sharedDoc.exists){
          var data = sharedDoc.data();
          if(data.overrides) localStorage.setItem(CATALOG_OVERRIDES_KEY, JSON.stringify(data.overrides));
          if(data.order) localStorage.setItem(CATALOG_ORDER_KEY, JSON.stringify(data.order));
          if(data.deleted) localStorage.setItem(CATALOG_DELETED_KEY, JSON.stringify(data.deleted));
          if(data.added) localStorage.setItem(CATALOG_ADDED_KEY, JSON.stringify(data.added));
          if(data.config) localStorage.setItem(CONFIG_KEY, JSON.stringify(data.config));
        }
        cloudReady = true;
        setCloudStatus("synced");
        if(!timedOut){
          clearTimeout(timer);
          onDone();
        } else {
          // boot() already ran without this data (the 4s timeout gave up
          // before a slow connection finished fetching it -- a real
          // incident: a coworker's first-ever visit on a weak connection
          // showed stale defaults, deleted items included, until a manual
          // refresh). Re-apply catalog/config now that it's finally here
          // and re-render, so a slow first load self-corrects instead of
          // silently saving data nobody sees.
          var cfg = loadConfig();
          STORES = cfg.stores;
          STAFF = cfg.staff;
          catalog = loadCatalog();
          render();
        }
      }).catch(function(){
        setCloudStatus("error");
        if(!timedOut){ clearTimeout(timer); onDone(); }
      });
    }catch(e){
      onDone();
    }
  }

  function loadCatalog(){
    var cat = defaultCatalog();
    var deletedIds = readJSON(CATALOG_DELETED_KEY, []);
    if(deletedIds.length) cat = cat.filter(function(item){ return deletedIds.indexOf(item.id) === -1; });
    // Manually-added items merge in here too, before overrides/order are
    // applied, so they're just as editable/reorderable as a default item.
    var added = readJSON(CATALOG_ADDED_KEY, []);
    if(added.length){
      var addedLive = deletedIds.length ? added.filter(function(item){ return deletedIds.indexOf(item.id) === -1; }) : added;
      cat = cat.concat(addedLive);
    }
    var overrides = readJSON(CATALOG_OVERRIDES_KEY, {});
    var order = readJSON(CATALOG_ORDER_KEY, {});

    // Field-level edits (unit, par, supplier, etc.) apply onto whatever the
    // current default item looks like. An override for an id that no longer
    // exists (an item was removed in a later catalog update) is simply
    // never applied -- harmless leftover, not an error.
    cat.forEach(function(item){
      var o = overrides[item.id];
      if(!o) return;
      Object.keys(o).forEach(function(field){ item[field] = o[field]; });
    });

    // Custom fridge-walk order applies within each store+supplier+section
    // group (food and Bar are reordered independently -- see
    // isBarCategory). Items from the saved order that still exist keep
    // that relative sequence; anything new in that group (added since the
    // order was last saved) gets appended after them, in the default
    // catalog's own order, rather than being lost or inserted arbitrarily.
    Object.keys(order).forEach(function(key){
      var slots = [];
      cat.forEach(function(item, idx){
        var itemKey = item.store+"|"+item.supplier+"|"+(isBarCategory(item.category)?"bar":"food");
        if(itemKey === key) slots.push(idx);
      });
      if(slots.length === 0) return;
      var byId = {};
      cat.forEach(function(item){ byId[item.id] = item; });
      var currentIds = slots.map(function(idx){ return cat[idx].id; });
      var savedIds = order[key].filter(function(id){ return currentIds.indexOf(id) !== -1; });
      var newIds = currentIds.filter(function(id){ return savedIds.indexOf(id) === -1; });
      var finalIds = savedIds.concat(newIds);
      slots.forEach(function(slotIdx, i){ cat[slotIdx] = byId[finalIds[i]]; });
    });

    return cat;
  }

  // Records one field edit for one item, merged into whatever's already
  // saved for it -- never a wholesale catalog snapshot.
  function saveCatalogFieldEdit(itemId, field, value){
    var overrides = readJSON(CATALOG_OVERRIDES_KEY, {});
    if(!overrides[itemId]) overrides[itemId] = {};
    overrides[itemId][field] = value;
    writeJSON(CATALOG_OVERRIDES_KEY, overrides);
    scheduleCatalogSync();
  }

  // Records the fridge-walk order for one store+supplier group.
  function saveCatalogOrder(store, supplier, section, orderedIds){
    var order = readJSON(CATALOG_ORDER_KEY, {});
    order[store+"|"+supplier+"|"+section] = orderedIds;
    writeJSON(CATALOG_ORDER_KEY, order);
    scheduleCatalogSync();
  }

  // Manual delete from Item Catalog -- a deleted id is excluded in
  // loadCatalog() regardless of what defaultCatalog() does, same as any
  // other override surviving a future catalog data change.
  function deleteCatalogItem(itemId){
    var deleted = readJSON(CATALOG_DELETED_KEY, []);
    if(deleted.indexOf(itemId) === -1) deleted.push(itemId);
    writeJSON(CATALOG_DELETED_KEY, deleted);
    scheduleCatalogSync();
  }

  // Simple slug + timestamp -- unique enough without needing to check
  // against existing ids, and stable once created (edits/reorders/deletes
  // all key off this id same as any default item).
  function generateItemId(store, name){
    var slug = String(name || "item").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "item";
    return "custom-" + store + "-" + slug + "-" + Date.now().toString(36);
  }

  function addCatalogItem(item){
    var added = readJSON(CATALOG_ADDED_KEY, []);
    added.push(item);
    writeJSON(CATALOG_ADDED_KEY, added);
    scheduleCatalogSync();
  }

  function resetCatalogEdits(){
    writeJSON(CATALOG_OVERRIDES_KEY, {});
    writeJSON(CATALOG_ORDER_KEY, {});
    writeJSON(CATALOG_DELETED_KEY, []);
    writeJSON(CATALOG_ADDED_KEY, []);
    scheduleCatalogSync();
  }

  // Locations (rename only -- a whole new store would have no catalog
  // items and nowhere to get them from) and Staff (full add/rename/
  // remove, per store) are real config now, not just the Settings
  // concept-preview mockup. Same shape as the catalog: always rebuilt
  // from the hardcoded defaults with a saved override layered on top, so
  // a future code change to the defaults still reaches everyone.
  function loadConfig(){
    var saved = readJSON(CONFIG_KEY, {});
    var stores = defaultStores().map(function(s){
      var overrideName = saved.storeNames && saved.storeNames[s.id];
      return { id:s.id, icon:s.icon, name: overrideName || s.name };
    });
    var defStaff = defaultStaff();
    var staff = {};
    stores.forEach(function(s){
      var savedForStore = saved.staff && saved.staff[s.id];
      var def = defStaff[s.id] || { kitchen:[], bar:[] };
      staff[s.id] = {
        kitchen: (savedForStore && savedForStore.kitchen) || def.kitchen,
        bar: (savedForStore && savedForStore.bar) || def.bar
      };
    });
    return { stores: stores, staff: staff };
  }

  function saveConfig(cfg){
    var storeNames = {};
    cfg.stores.forEach(function(s){ storeNames[s.id] = s.name; });
    writeJSON(CONFIG_KEY, { storeNames: storeNames, staff: cfg.staff });
    scheduleCatalogSync();
  }

  // Keyed by section too (kitchen/bar) -- they're independent sessions now,
  // not a shared one that two different people filling it out at the same
  // time on two phones could silently clobber each other's entries in.
  function sessionKey(store, cycle, section){ return SESSION_KEY_PREFIX + store + "_" + cycle + "_" + section; }
  function loadSession(store, cycle, section){
    var session = readJSON(sessionKey(store, cycle, section), { items:{}, staffName:null, startedAt:null });
    if(!session.collapsed) session.collapsed = {}; // supplier-group collapse overrides
    return session;
  }
  function saveSession(store, cycle, section, session){ writeJSON(sessionKey(store, cycle, section), session); }
  function clearSession(store, cycle, section){ try{ localStorage.removeItem(sessionKey(store, cycle, section)); }catch(e){} }

  // A supplier group auto-collapses once every item in it is touched
  // (entered or skipped) — but a manual tap always overrides that default,
  // in either direction, until the user taps it again.
  function supplierCollapsed(session, supplier, remaining){
    var explicit = session.collapsed ? session.collapsed[supplier] : undefined;
    if(typeof explicit === "boolean") return explicit;
    return remaining === 0;
  }

  function loadAppState(){ return readJSON(APP_STATE_KEY, null); }
  function saveAppState(s){ writeJSON(APP_STATE_KEY, s); }

  /* ============================= STATE ============================= */

  var catalog; // assigned in boot(), after any cloud restore has had a chance to run first

  var state = {
    screen: "store",       // store | section | name | order | item-info | success
    store: null,
    section: null,         // "kitchen" | "bar" -- which independent list this session is
    staffName: null,
    cycle: nearestCycle(),
    itemInfoFilter: null, // set to the current store when Item Info opens; no combined "all" view
    lastSubmission: null,
    confirmSubmitOpen: false,
    confirmResetOpen: false,
    confirmDeleteItem: null, // itemId pending delete confirmation on Item Catalog, or null
    addItemOpen: false, // whether the "Add item" sheet is open on Item Catalog
    haveOrderInfoOpen: false, // whether the Have/Order explainer sheet is open on the order screen
    guideOpen: false, // whether the "?" how-this-list-works guide is open on the order screen
    reorderSupplier: null, // supplier name currently in drag-to-reorder mode on Item Info, or null
    reorderSection: null, // "food" | "bar" -- which half of that supplier is being reordered
    historyItems: undefined, // undefined = not fetched yet, null = loading, array = loaded (shared across everyone)
    historyError: false,
    historyFilter: null, // "store-section" key, or null for "All"
    historyMonth: null, // "YYYY-MM" being shown, or null = the newest month that has orders
    historyOlder: null, // "YYYY-MM" of the nearest older month with orders, or null if none
    historyNewer: null, // same, for newer
    historyReturnTo: null,
    historyWriteStatus: null, // null | "pending" | "ok" | "error" | "unavailable" -- shown on the success screen
    historyWriteError: null, // actual Firestore error code/message, shown alongside historyWriteStatus "error"
    searchQuery: "",
    showOnlyUnreviewed: false, // toggle on the order screen -- see renderOrderList()
    itemInfoSearch: "",
    expandedInfo: {}, // itemId -> true, which rows have their info panel open (transient, not persisted)
    customOnHand: {}, // itemId -> true, rows switched from the quick-pick dropdown to free typing
    openOnHandPicker: null, // itemId of the one custom dropdown currently open, or null
    printData: null,   // {storeName, cycle, staffName, date, items:[{item,order}]} for the print screen
    printReturnTo: "order",
    settingsReturnTo: "store"
  };

  function restoreAppState(){
    var saved = loadAppState();
    if(!saved) return;
    // "history" doesn't need a store/staffName to make sense of (it's not
    // scoped to one), unlike order/item-info which need the chosen store
    // restored alongside the screen.
    if(saved.screen === "history"){
      state.screen = "history";
      return;
    }
    if(saved.store && saved.screen === "section"){
      state.store = saved.store;
      state.screen = "section";
      return;
    }
    if(saved.store && (saved.screen === "order" || saved.screen === "item-info")){
      state.store = saved.store;
      state.section = saved.section || null;
      state.staffName = saved.staffName || null;
      state.cycle = saved.cycle || nearestCycle(state.store, state.section);
      fitCycleToList();
      state.screen = saved.screen;
      // Item Catalog has its own "which store's items am I viewing" state,
      // independent of the active order-list store (you can browse the
      // other store's catalog mid-session via its filter tabs) -- fall
      // back to the order-list store only if that was never recorded.
      if(saved.screen === "item-info") state.itemInfoFilter = saved.itemInfoFilter || saved.store;
    }
  }

  // Order days ("cycles"). Each list orders on its own days (settings.js
  // orderDays), Wed + Sun unless it says otherwise. A day's par lives in
  // "par" + its label -- parWed, parSun, parTue -- so the long-standing
  // Wed/Sun fields keep working untouched. (CYCLES itself is defined up in
  // DATA: the initial state calls nearestCycle() before this point runs.)
  function cyclesFor(store, section){
    var days = (SETTINGS.orderDays || {})[store + "|" + section];
    return days && days.length ? days : ["wed", "sun"];
  }
  function cyclesForItem(item){
    return cyclesFor(item.store, isBarCategory(item.category) ? "bar" : "kitchen");
  }
  // Whichever of the list's order days comes first from today.
  function nearestCycle(store, section){
    var today = new Date().getDay();
    var best = null, bestDist = 8;
    cyclesFor(store, section).forEach(function(c){
      var dist = (CYCLES[c].day - today + 7) % 7;
      if(dist < bestDist){ best = c; bestDist = dist; }
    });
    return best;
  }
  // A cycle left over from another list (e.g. "tue" after using DLC Bar,
  // then switching to Café) gets swapped for this list's nearest day.
  function fitCycleToList(){
    if(state.store && state.section && cyclesFor(state.store, state.section).indexOf(state.cycle) === -1){
      state.cycle = nearestCycle(state.store, state.section);
    }
  }

  function persistAppState(){
    saveAppState({ screen: state.screen, store: state.store, section: state.section, staffName: state.staffName, cycle: state.cycle, itemInfoFilter: state.itemInfoFilter });
  }

  function go(screen){
    state.screen = screen;
    persistAppState();
    render();
    window.scrollTo(0,0);
  }

  /* ============================= HELPERS ============================= */

  function fmt(n){
    return Number(n||0).toLocaleString("pt-PT", { maximumFractionDigits: 1 });
  }

  // Testing helpers (like "Fill test data") only show when the address has
  // ?test in it, e.g. https://…/bonita-order-list-demo/?test
  var TEST_MODE = /[?&]test(=|&|$)/.test(window.location.search);

  // Today as "YYYY-MM-DD" in the device's own time zone. toISOString() is
  // UTC, which stamped lists sent just after midnight with the day before
  // (and, at the start of a month, filed them under the previous month).
  function todayLocal(){
    var d = new Date();
    var pad = function(n){ return (n < 10 ? "0" : "") + n; };
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }
  // Short label shown right on the Have/Order boxes so no one has to guess
  // whether the number they're typing means units or boxes. Drops any
  // parenthetical supplier-pack detail ("units (x10)" -> "units") since
  // that's too long for the narrow cell -- the full string is still shown
  // in the Par line and Item Catalog.
  function primaryUnitWord(unit){
    var u = String(unit || "").trim();
    var m = u.match(/^([^\s(]+)/);
    return m ? m[1] : u;
  }
  // Scoped to one section (kitchen/bar) too -- see isBarCategory. This is
  // what actually keeps the two flows from ever seeing each other's items
  // anywhere (list, skip-section, fill-test-data, preview, submit, jump-
  // to-untouched all build on this one function).
  function itemsForStore(store, section){
    return catalog.filter(function(i){ return i.store === store && isBarCategory(i.category) === (section === "bar"); });
  }
  function cycleLabel(cycle){ return CYCLES[cycle] ? CYCLES[cycle].label : cycle; }
  function parField(cycle){ return "par" + cycleLabel(cycle); }
  // A day with no par set yet (e.g. DLC Bar's new Tuesday) starts from the
  // Wed par, so the targets that were already there carry over.
  function parFor(item, cycle){
    var p = item[parField(cycle)];
    return p != null ? p : item.parWed;
  }
  function sectionLabel(section){ return section === "bar" ? "Bar" : "Kitchen"; }

  // Accent-insensitive search (á/ç/etc. shouldn't have to be typed exactly)
  // across name, Spanish name, supplier, category and unit.
  function normalizeSearch(s){
    return String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  }
  function matchesSearch(item, query){
    if(!query) return true;
    var q = normalizeSearch(query);
    var haystack = normalizeSearch([item.name, item.nameEs, item.supplier, item.category, item.unit].filter(Boolean).join(" "));
    return haystack.indexOf(q) !== -1;
  }
  function escHtml(s){
    return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  }

  function entryFor(session, item){
    if(!session.items[item.id]){
      session.items[item.id] = { onHand:"", order:"", manualOrder:false, skipped:false };
    }
    return session.items[item.id];
  }

  function recomputeOrder(entry, item){
    if(entry.manualOrder) return;
    var onHand = entry.onHand === "" ? 0 : parseFloat(entry.onHand) || 0;
    var par = parFor(item, state.cycle);
    var suggested = Math.max(par - onHand, 0);
    entry.order = String(suggested);
  }

  // An item tracked by eye as a fraction of a box (trackAsBoxFraction:true
  // — see Apples) gets quarter-box quick-picks with friendly glyphs instead
  // of raw decimals like "0.25", since nobody's actually counting individual
  // apples to produce that number. Deliberately its own flag, separate from
  // unitsPerBox, so editing the "Units / box" field for an unrelated item
  // never silently flips its picker into fraction mode.
  function isBoxFractionItem(item){
    return item.trackAsBoxFraction === true;
  }
  var BOX_FRACTION_GLYPHS = { 0:"Empty", 0.25:"¼", 0.5:"½", 0.75:"¾", 1:"Full", 1.25:"1¼", 1.5:"1½", 1.75:"1¾", 2:"2" };
  function fmtBoxFraction(n){
    return BOX_FRACTION_GLYPHS.hasOwnProperty(n) ? BOX_FRACTION_GLYPHS[n] : fmt(n);
  }

  // Quick-pick values for the "You have" dropdown: 0-20 covers most
  // real counts, a few round numbers beyond that for high-count items,
  // and the item's own par targets (even fractional ones, like 0.5) so
  // "right at par" is always one tap away. The current value is folded
  // in too, so switching back from manual entry never hides what's there.
  function onHandOptions(item, currentValue){
    var opts = [];
    if(isBoxFractionItem(item)){
      opts = [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];
    } else {
      for(var i=0;i<=10;i++) opts.push(i);
    }
    cyclesForItem(item).map(function(c){ return parFor(item, c); }).forEach(function(p){
      if(p!=null && opts.indexOf(p)===-1) opts.push(p);
    });
    var cv = parseFloat(currentValue);
    if(currentValue !== "" && !isNaN(cv) && opts.indexOf(cv)===-1) opts.push(cv);
    opts.sort(function(a,b){ return a-b; });
    return opts;
  }

  function isTouched(entry){
    return entry.skipped || entry.onHand !== "";
  }

  // Two different things, deliberately kept apart:
  //  - "Supplier only sells in" (packType + unitsPerBox): staff count
  //    something smaller than the supplier sells (cans of tuna, sold only
  //    in boxes of 10), so the order has to round up to whole packs and
  //    say so. unitsPerBox keeps its old name so existing saved edits
  //    still apply; items saved before packType existed default to "box",
  //    which is what they always meant.
  //  - "What's inside" (contents): free text, no math -- for items counted
  //    and ordered in the same thing (mango: boxes) where staff just want
  //    to know what a box holds ("2 bags of 2.5 kg").
  var PACK_TYPES = [
    { id:"box",  one:"box",  many:"boxes" },
    { id:"bag",  one:"bag",  many:"bags" },
    { id:"tray", one:"tray", many:"trays" },
    { id:"case", one:"case", many:"cases" },
    { id:"pack", one:"pack", many:"packs" }
  ];
  function packTypeOf(item){
    var id = item.packType || "box";
    return PACK_TYPES.filter(function(t){ return t.id === id; })[0] || PACK_TYPES[0];
  }
  function packWord(item, n){
    var t = packTypeOf(item);
    return n === 1 ? t.one : t.many;
  }
  function capitalize(s){ return s.charAt(0).toUpperCase() + s.slice(1); }
  // "boxes" -> "box", "cans" -> "can" -- just enough for "1 box = ..."
  // labels, not a general English singularizer.
  function unitSingular(unit){
    var w = primaryUnitWord(unit).toLowerCase();
    var known = PACK_TYPES.filter(function(t){ return t.many === w || t.one === w; })[0];
    if(known) return known.one;
    if(/(ch|sh|x)es$/.test(w)) return w.slice(0, -2);
    if(/[^s]s$/.test(w)) return w.slice(0, -1);
    return w;
  }
  // Counting in boxes AND selling in boxes ("1 box = 2 boxes") is the mix-up
  // this split exists to stop -- the card flags it, and the conversion is
  // ignored everywhere so it can't print nonsense in the meantime.
  function packClash(item){
    return !!(item.unitsPerBox || item.packType) && unitSingular(item.unit) === packTypeOf(item).one;
  }
  function hasActivePack(item){
    return !!item.unitsPerBox && !packClash(item);
  }
  // "sold in boxes of 10 cans" -- shown on the order row so staff always see
  // what the supplier order will be in, not only on the printed order.
  function packSummary(item){
    if(!hasActivePack(item)) return null;
    return "sold in " + packWord(item, 2) + " of " + fmt(item.unitsPerBox) + " " + item.unit;
  }
  // "1 box = 2 bags of 2.5 kg" (or "Inside: ..." when there's no unit word).
  function contentsSummary(item){
    if(!item.contents) return null;
    var one = unitSingular(item.unit);
    return (one && one !== "—" ? "1 " + one + " = " : "Inside: ") + item.contents;
  }
  function packsFor(item, order){
    return Math.ceil(order / item.unitsPerBox - 1e-9);
  }

  // Single rounding rule: if the supplier only sells whole packs, Order
  // always rounds UP to whole packs. Purely informational — never blocks
  // submission. An order that doesn't fill whole packs gets a warning
  // ("you'll get 1 box (10 cans)"); one that does just gets a quiet
  // "= 2 boxes". Same conversion printQty() uses for the actual supplier
  // order, so the list always matches what ends up on the printed order.
  function packNote(item, entry){
    if(!hasActivePack(item)) return null;
    var order = parseFloat(entry.order);
    if(!order || order <= 0) return null;
    var m = item.unitsPerBox;
    var packs = packsFor(item, order);
    var remainder = order % m;
    if(Math.abs(remainder) < 1e-6 || Math.abs(remainder - m) < 1e-6){
      return { warn:false, text:"= " + packs + " " + packWord(item, packs) };
    }
    return { warn:true, text:"You'll get " + packs + " " + packWord(item, packs) + " (" + fmt(packs * m) + " " + item.unit +
      ") — only sold in " + packWord(item, 2) + " of " + fmt(m) };
  }

  // Live weight reference — only meaningful (and only shown) when the item
  // has a weightPerUnit set. Order is entered in the item's natural unit.
  function liveCalc(item, entry){
    if(!item.weightPerUnit) return null;
    var order = parseFloat(entry.order) || 0;
    var total = order * item.weightPerUnit;
    return fmt(total) + "g total";
  }

  // Pack weight is derived, never stored — unitsPerBox × weightPerUnit.
  function boxWeight(item){
    if(!item.unitsPerBox || !item.weightPerUnit) return null;
    return item.unitsPerBox * item.weightPerUnit;
  }

  /* ============================= RENDER ROOT ============================= */

  var app = document.getElementById("app");

  function render(){
    // A row auto-collapsing (e.g. a supplier/section finishing and folding
    // up) shrinks the page height above wherever you're looking, which
    // otherwise visibly drags the whole list up/down under you. Anchor to
    // whichever item row is currently topmost on screen before rebuilding
    // the DOM, then nudge the scroll position after so that same row
    // stays exactly where it was. Also remember which supplier group that
    // row belonged to: if the row itself just got folded away (the exact
    // case that matters most -- finishing the *last* item in a section is
    // what triggers the collapse), there's no "same pixel" position left
    // to restore, so fall back to scrolling that section's header to the
    // top instead of leaving the scroll wherever it happened to land.
    var anchorId = null, anchorTop = 0, anchorSupplier = null;
    var rows = app.querySelectorAll("[data-item]");
    for(var i=0;i<rows.length;i++){
      var rect = rows[i].getBoundingClientRect();
      if(rect.bottom > 0){
        anchorId = rows[i].getAttribute("data-item");
        anchorTop = rect.top;
        var grp = rows[i].closest(".supplier-group");
        var head = grp && grp.querySelector(".supplier-head");
        if(head) anchorSupplier = head.getAttribute("data-supplier");
        break;
      }
    }

    var html = "";
    if(state.screen === "store") html = renderStoreSelect();
    else if(state.screen === "section") html = renderSectionSelect();
    else if(state.screen === "name") html = renderNameSelect();
    else if(state.screen === "order") html = renderOrderList();
    else if(state.screen === "item-info") html = renderItemInfo();
    else if(state.screen === "submitting") html = renderSubmitting();
    else if(state.screen === "success") html = renderSuccess();
    else if(state.screen === "print") html = renderPrintView();
    else if(state.screen === "history"){
      if(state.historyItems === undefined) loadHistory();
      html = renderHistory();
    }
    else if(state.screen === "settings") html = renderSettingsPreview();
    app.innerHTML = html;
    updateStickyOffsets();
    initSortable();

    if(anchorId){
      var freshEl = app.querySelector('[data-item="'+anchorId+'"]');
      if(freshEl){
        var delta = freshEl.getBoundingClientRect().top - anchorTop;
        if(delta) window.scrollBy(0, delta);
      } else if(anchorSupplier){
        var freshHead = app.querySelector('.supplier-head[data-supplier="'+anchorSupplier+'"]');
        if(freshHead){
          var contentTopPx = parseFloat(app.style.getPropertyValue("--content-top")) || 0;
          var headDelta = freshHead.getBoundingClientRect().top - contentTopPx;
          if(headDelta) window.scrollBy(0, headDelta);
        }
      }
    }
  }

  // The order list header (store/search/cycle/progress/columns) and the
  // Item Info header (store/search) are different heights, and both can
  // change height on their own (search clear button appearing, etc.) — so
  // rather than guess a pixel offset for where the supplier header should
  // stick, measure what's actually on screen after every render.
  // Only the thin bar right above the list (column labels on the order
  // list, filter tabs on Item Info) stays pinned while scrolling — the
  // heavier identity/search/cycle block above it scrolls away, so a small
  // phone screen gives the actual list as much room as possible. The
  // supplier header sticks right below whichever thin bar is present.
  function updateStickyOffsets(){
    var anchor = app.querySelector(".column-header") || app.querySelector(".filter-tabs");
    var anchorH = anchor ? anchor.getBoundingClientRect().height : 0;
    app.style.setProperty("--content-top", anchorH + "px");
  }

  // Reordering permutes the item's *position in the catalog array itself*
  // rather than adding a sort-index field — items keep their absolute
  // "slots" (so other suppliers/stores are untouched) but the slots
  // belonging to this store+supplier get filled with the new sequence.
  // Bar and food are reordered independently within a supplier (Bar stays
  // a separate section, never interleaved with food items even while
  // dragging), so this only touches the slots belonging to that one section.
  function reorderSupplierItems(store, supplier, section, newOrderIds){
    var slots = [];
    catalog.forEach(function(item, idx){
      if(item.store === store && item.supplier === supplier && (isBarCategory(item.category)?"bar":"food") === section) slots.push(idx);
    });
    var byId = {};
    catalog.forEach(function(item){ byId[item.id] = item; });
    slots.forEach(function(slotIdx, i){
      if(newOrderIds[i] && byId[newOrderIds[i]]) catalog[slotIdx] = byId[newOrderIds[i]];
    });
  }

  // SortableJS (loaded via CDN) drives the actual touch/mouse dragging —
  // native HTML5 drag-and-drop barely works on touchscreens, but a real
  // drag library handles that properly. Re-initializes whenever the
  // reorder list is freshly rendered (a new DOM node each time).
  function initSortable(){
    var container = app.querySelector(".reorder-list");
    if(!container || typeof Sortable === "undefined") return;
    new Sortable(container, {
      handle: ".drag-handle",
      animation: 150,
      onEnd: function(){
        var ids = Array.prototype.map.call(container.querySelectorAll("[data-item]"), function(el){
          return el.getAttribute("data-item");
        });
        reorderSupplierItems(state.itemInfoFilter, state.reorderSupplier, state.reorderSection, ids);
        saveCatalogOrder(state.itemInfoFilter, state.reorderSupplier, state.reorderSection, ids);
      }
    });
  }

  /* ============================= SCREEN 1: STORE SELECT ============================= */

  function renderStoreSelect(){
    var cards = STORES.map(function(s){
      return '<div class="choice-card" data-action="pick-store" data-store="'+s.id+'">'+
        '<div class="icon">'+s.icon+'</div>'+
        '<div class="label">'+escHtml(s.name)+'</div>'+
        '<div class="sub">Wed &amp; Sun ordering</div>'+
      '</div>';
    }).join("");
    return (
      '<div class="centered-screen">'+
        '<div class="heading">'+
          '<div class="wordmark">Bonita</div>'+
          '<h1>Which location?</h1>'+
          '<div class="script">let\'s see what the shelves need</div>'+
        '</div>'+
        '<div class="choice-grid">'+cards+'</div>'+
        '<div class="steps"><span class="active"></span><span></span><span></span></div>'+
        '<button class="link-btn" data-action="open-settings">⚙ Settings (preview)</button>'+
      '</div>'
    );
  }

  /* ============================= SCREEN 2: SECTION SELECT ============================= */

  // Kitchen and Bar are fully independent from here on -- separate
  // session, separate staff list, separate submission -- because they're
  // always filled out by two different people, sometimes at the exact
  // same time on two different phones. Before this screen existed they
  // shared one session per store+cycle, which meant one person's edits
  // could silently overwrite the other's.
  function renderSectionSelect(){
    var storeName = STORES.filter(function(s){return s.id===state.store;})[0].name;
    var sections = [
      { id:"kitchen", icon:"🍳", label:"Kitchen" },
      { id:"bar", icon:"🍹", label:"Bar" }
    ];
    var cards = sections.map(function(sec){
      return '<div class="choice-card" data-action="pick-section" data-section="'+sec.id+'">'+
        '<div class="icon">'+sec.icon+'</div>'+
        '<div class="label">'+sec.label+'</div>'+
      '</div>';
    }).join("");
    return (
      '<div class="back-row" data-action="back-to-store">‹ '+escHtml(storeName)+'</div>'+
      '<div class="centered-screen">'+
        '<div class="heading">'+
          '<h1>Kitchen or Bar?</h1>'+
          '<div class="script">each has its own list</div>'+
        '</div>'+
        '<div class="choice-grid">'+cards+'</div>'+
        '<div class="steps"><span></span><span class="active"></span><span></span></div>'+
      '</div>'
    );
  }

  // Visual concept only — nothing here is wired up or persisted. It exists
  // to show what per-company configuration would look like if this became
  // a product other businesses could set up for themselves, instead of
  // cycles/suppliers/locations/staff being fixed in the code as they are
  // today for Bonita specifically.
  function renderSettingsPreview(){
    function staticSection(title, hint, items, addLabel){
      var rows = items.map(function(i){
        return '<div class="settings-row"><span>'+escHtml(i)+'</span><button class="settings-row-btn" disabled>Edit</button></div>';
      }).join("");
      return (
        '<div class="settings-section">'+
          '<h3>'+title+'</h3>'+
          '<p class="settings-hint">'+hint+'</p>'+
          rows+
          '<button class="settings-add" disabled>+ '+addLabel+'</button>'+
        '</div>'
      );
    }
    var allSuppliers = [];
    catalog.forEach(function(i){ if(allSuppliers.indexOf(i.supplier)===-1) allSuppliers.push(i.supplier); });

    // Locations: rename only. Adding a whole new location isn't offered --
    // it would arrive with zero catalog items and no way to add any yet,
    // so it wouldn't actually be usable.
    var locationsSection = (
      '<div class="settings-section">'+
        '<h3>Locations</h3>'+
        '<p class="settings-hint">The store(s) staff pick from at the start. Renaming is real; adding a '+
          'whole new location isn\'t supported yet — it would need its own item catalog too.</p>'+
        STORES.map(function(s){
          return '<div class="settings-row">'+
            '<input type="text" class="settings-input" value="'+escHtml(s.name)+'" data-action="edit-store-name" data-store="'+s.id+'">'+
          '</div>';
        }).join("")+
      '</div>'
    );

    // Staff: full add/rename/remove, per store.
    var staffSection = (
      '<div class="settings-section">'+
        '<h3>Staff</h3>'+
        '<p class="settings-hint">Names shown on the name-select screen — per location and section '+
          '(Kitchen/Bar), since those are always different people.</p>'+
        STORES.map(function(s){
          var bySection = STAFF[s.id] || { kitchen:[], bar:[] };
          var sectionBlocks = ["kitchen", "bar"].map(function(sec){
            var names = bySection[sec] || [];
            var rows = names.map(function(name, idx){
              return '<div class="settings-row">'+
                '<input type="text" class="settings-input" value="'+escHtml(name)+'" data-action="edit-staff-name" data-store="'+s.id+'" data-section="'+sec+'" data-index="'+idx+'">'+
                '<button class="settings-remove-btn" data-action="remove-staff" data-store="'+s.id+'" data-section="'+sec+'" data-index="'+idx+'">Remove</button>'+
              '</div>';
            }).join("");
            return '<div class="settings-subsection"><h5>'+sectionLabel(sec)+'</h5>'+rows+
              '<button class="settings-add real" data-action="add-staff" data-store="'+s.id+'" data-section="'+sec+'">+ Add a staff member</button>'+
            '</div>';
          }).join("");
          return '<div class="settings-substore"><h4>'+escHtml(s.name)+'</h4>'+sectionBlocks+'</div>';
        }).join("")+
      '</div>'
    );

    return (
      '<div class="back-row" data-action="close-settings">‹ Back</div>'+
      '<div class="settings-page">'+
        '<div class="settings-banner">'+
          '<b>Concept preview</b> — Order cycles and Providers below aren\'t editable yet (par values and '+
          'the supplier list are wired more deeply into the catalog than a quick settings screen can change). '+
          'Locations and Staff, further down, are real.'+
        '</div>'+
        '<h1 class="settings-title">Settings</h1>'+
        staticSection("Order cycles", "How often this business orders, and what to call each cycle.", ["Wed", "Sun"], "Add a cycle")+
        locationsSection+
        staticSection("Providers", "Every supplier currently used across the catalog.", allSuppliers, "Add a provider")+
        staffSection+
        '<div class="settings-section">'+
          '<h3>Reset this device</h3>'+
          '<p class="settings-hint">Clears every in-progress list, submission, and catalog edit saved in '+
            'this browser.</p>'+
          '<button class="settings-danger" data-action="request-reset">🗑 Reset everything on this device</button>'+
        '</div>'+
      '</div>'+
      (state.confirmResetOpen ? renderResetConfirmSheet() : '')
    );
  }

  /* ============================= SCREEN 3: NAME SELECT ============================= */

  function renderNameSelect(){
    var rows = ((STAFF[state.store] && STAFF[state.store][state.section]) || []).map(function(n){
      return '<div class="name-row" data-action="pick-name" data-name="'+escHtml(n)+'">'+
        '<span>'+escHtml(n)+'</span><span class="chevron">›</span>'+
      '</div>';
    }).join("");
    return (
      '<div class="back-row" data-action="back-to-section">‹ '+sectionLabel(state.section)+'</div>'+
      '<div class="centered-screen">'+
        '<div class="heading">'+
          '<h1>Who\'s filling this out?</h1>'+
          '<div class="script">just so we know who to thank</div>'+
        '</div>'+
        '<div class="name-list">'+rows+'</div>'+
        '<div class="steps"><span></span><span></span><span class="active"></span></div>'+
      '</div>'
    );
  }

  /* ============================= SCREEN 4: ORDER LIST ============================= */

  // Two-level grouping: supplier (the brief's required grouping), then
  // category as a sub-header where the catalog has one — mirrors how the
  // real Café order sheets are laid out. Items with no category (e.g. the
  // still-placeholder DLC list) fall into one unlabeled bucket per supplier.
  // Fixed display order for known suppliers (Eugen before Asko), independent
  // of whatever order they happen to appear in the catalog array. Anything
  // not listed here falls in after, in first-appearance order.
  var SUPPLIER_ORDER = ["Eugen", "Asko"];

  // Suppliers already in use for a store — drives the Supplier dropdown on
  // Item Info. Reassigning to a new supplier that's never been used before
  // isn't offered here on purpose; that's a bigger change than a per-item
  // fix and is worth a real conversation, not a stray typo in a dropdown.
  function suppliersForStore(store){
    var seen = {};
    var list = [];
    catalog.forEach(function(i){
      if(i.store === store && !seen[i.supplier]){ seen[i.supplier] = true; list.push(i.supplier); }
    });
    list.sort(function(a, b){
      var ia = SUPPLIER_ORDER.indexOf(a), ib = SUPPLIER_ORDER.indexOf(b);
      if(ia === -1) ia = SUPPLIER_ORDER.length;
      if(ib === -1) ib = SUPPLIER_ORDER.length;
      return ia - ib;
    });
    return list;
  }

  // Bar is a different department, not just another food category -- it
  // keeps its own hard section break (and its own independent reorder
  // scope) separate from everything else in the supplier, while all the
  // *food* categories (Dairy, Produce, etc.) no longer do.
  function isBarCategory(category){
    return category === "Bar" || (!!category && category.indexOf("Bar:") === 0);
  }

  // Groups by supplier, then splits each supplier into two flat lists:
  // regular items and Bar items. Category is no longer a hard section
  // break within either list -- real fridges/shelves don't respect the
  // app's category labels any more than they respect alphabetical order.
  // Items stay in whatever order the catalog array has them in (the
  // default authoring order, or a fridge-walk order once someone's
  // dragged them), and each item shows its category as a small inline
  // tag instead of a header.
  function groupBySupplier(items){
    var supplierOrder = [];
    var suppliers = {};
    items.forEach(function(item){
      if(!suppliers[item.supplier]){
        suppliers[item.supplier] = { supplier:item.supplier, items:[], barItems:[] };
        supplierOrder.push(item.supplier);
      }
      var sg = suppliers[item.supplier];
      (isBarCategory(item.category) ? sg.barItems : sg.items).push(item);
    });
    supplierOrder.sort(function(a, b){
      var ia = SUPPLIER_ORDER.indexOf(a), ib = SUPPLIER_ORDER.indexOf(b);
      if(ia === -1) ia = SUPPLIER_ORDER.length;
      if(ib === -1) ib = SUPPLIER_ORDER.length;
      return ia - ib;
    });
    return supplierOrder.map(function(s){ return suppliers[s]; });
  }

  function renderOrderList(){
    var items = itemsForStore(state.store, state.section);
    var session = loadSession(state.store, state.cycle, state.section);
    items.forEach(function(item){
      var entry = entryFor(session, item);
      recomputeOrder(entry, item);
    });
    saveSession(state.store, state.cycle, state.section, session);

    var touchedCount = items.filter(function(i){ return isTouched(entryFor(session,i)); }).length;
    var pct = items.length ? Math.round((touchedCount/items.length)*100) : 0;
    var storeName = STORES.filter(function(s){return s.id===state.store;})[0].name;

    // Search filters which rows render, but progress/session/submit always
    // reason about the full item list, not just what's currently visible.
    var visibleItems = items.filter(function(i){ return matchesSearch(i, state.searchQuery); });
    if(state.showOnlyUnreviewed) visibleItems = visibleItems.filter(function(i){ return !isTouched(entryFor(session,i)); });
    var groups = groupBySupplier(visibleItems);
    var groupsHtml = groups.map(function(g){
      // itemsForStore already scoped everything to this session's one
      // section, so only one of g.items/g.barItems is ever populated here
      // -- pick whichever (groupBySupplier itself is shared with Item
      // Catalog's store-wide view, which still needs the split).
      var sectionItems = state.section === "bar" ? g.barItems : g.items;
      var remaining = sectionItems.filter(function(i){ return !isTouched(entryFor(session,i)); }).length;
      var skippedCount = sectionItems.filter(function(i){ return entryFor(session,i).skipped; }).length;
      // Search and the "only unreviewed" filter both always show full
      // results, regardless of collapse state -- otherwise a manually or
      // auto-collapsed group would hide exactly the items someone's trying
      // to surface.
      var collapsed = (state.searchQuery || state.showOnlyUnreviewed) ? false : supplierCollapsed(session, g.supplier, remaining);
      var gs = escHtml(g.supplier);
      var skipBtn =
        (remaining > 0 ? '<button class="skip-section-btn" data-action="skip-section" data-supplier="'+gs+'">Skip rest</button>' : "")+
        (skippedCount > 0 ? '<button class="skip-section-btn unskip" data-action="unskip-section" data-supplier="'+gs+'">Unskip all</button>' : "");
      var rowsHtml = collapsed ? "" : (
        (skipBtn ? '<div class="section-actions">'+skipBtn+'</div>' : "") +
        sectionItems.map(function(item){ return renderItemCard(item, entryFor(session,item)); }).join("")
      );
      return (
        '<div class="supplier-group">'+
          '<button class="supplier-head" data-action="toggle-supplier" data-supplier="'+gs+'">'+
            '<h2>'+gs+'</h2>'+
            '<span class="supplier-head-right"><span class="count">'+
              (remaining===0 ? "all reviewed" : remaining+" left")+
            '</span><span class="chevron">'+(collapsed?"▸":"▾")+'</span></span>'+
          '</button>'+
          rowsHtml+
        '</div>'
      );
    }).join("");
    if(visibleItems.length === 0){
      groupsHtml = state.searchQuery
        ? '<div class="empty-search">No items match "'+escHtml(state.searchQuery)+'".</div>'
        : '<div class="empty-search">🎉 Nothing left to review — everything is entered or skipped.</div>';
    }

    return (
      '<div class="app-header">'+
        '<div class="row1 order-top">'+
          '<div class="identity"><span class="store">'+escHtml(storeName)+' · '+sectionLabel(state.section)+'</span><span class="staff">'+escHtml(state.staffName)+'</span></div>'+
          '<div class="header-actions">'+
            '<button class="icon-btn" data-action="open-item-info" title="Item catalog"><span>📖</span><span class="icon-btn-label">Catalog</span></button>'+
            '<button class="icon-btn" data-action="open-history" title="Order history"><span>🕑</span><span class="icon-btn-label">History</span></button>'+
            '<button class="icon-btn" data-action="open-settings" title="Settings (preview)"><span>⚙</span><span class="icon-btn-label">Settings</span></button>'+
            '<button class="icon-btn" data-action="switch-user" title="Switch store / name"><span>⇄</span><span class="icon-btn-label">Switch</span></button>'+
          '</div>'+
        '</div>'+
        '<div class="search-row">'+
          '<input type="text" class="search-input" placeholder="Search items…" value="'+escHtml(state.searchQuery)+'" data-action="search-query">'+
          (state.searchQuery ? '<button class="search-clear" data-action="clear-search" title="Clear search">✕</button>' : '')+
        '</div>'+
        // Help sits at the far end of the order-day row: easy to spot for
        // someone new, without taking first place among the buttons above.
        '<div class="cycle-row">'+
          '<div class="cycle-toggle">'+
            cyclesFor(state.store, state.section).map(function(c){
              return '<button class="'+(state.cycle===c?'active':'')+'" data-action="set-cycle" data-cycle="'+c+'">'+cycleLabel(c)+' cycle</button>';
            }).join("")+
          '</div>'+
          '<button class="icon-btn help-btn" data-action="open-guide" title="How this list works"><span>?</span><span class="icon-btn-label">Help</span></button>'+
        '</div>'+
        '<div class="progress-line"><span class="num">'+touchedCount+' of '+items.length+' reviewed</span>'+
          '<div class="progress-bar"><i style="width:'+pct+'%"></i></div></div>'+
        '<button class="unreviewed-toggle '+(state.showOnlyUnreviewed?'active':'')+'" data-action="toggle-unreviewed-filter">'+
          (state.showOnlyUnreviewed ? '👁 Showing only unreviewed — tap to show all' : '👁 Show only unreviewed')+
        '</button>'+
        '<div class="column-header row-grid"><span></span><span></span><span>Have</span><span>Order</span>'+
          '<button class="info-caret" data-action="open-have-order-info" title="What do Have and Order mean?">ⓘ</button>'+
        '</div>'+
      '</div>'+
      '<div class="list-body">'+groupsHtml+'</div>'+
      '<div class="bottom-bar">'+
        '<button class="submit-btn" data-action="preview-print">🖨 Preview list</button>'+
        // Only when the app is opened with ?test in the address, so staff
        // can't fill a real list with made-up numbers by accident.
        (TEST_MODE ? '<button class="link-btn" data-action="fill-test-data">⚡ Fill test data (testing only)</button>' : '')+
      '</div>'+
      (state.haveOrderInfoOpen ? renderHaveOrderInfoSheet() : "")+
      (state.guideOpen ? renderGuideSheet() : "")
    );
  }

  // "You have" defaults to a compact quick-pick dropdown (tap instead of
  // typing + no keyboard popping up) with the full free-text field kept one
  // tap away via "Other…", for whatever number isn't on the list.
  // Native <select> opens the OS's own picker (a full-width wheel on iOS,
  // a big modal list on Android) - no CSS can shrink that. This is a small
  // custom dropdown instead: same width as the box, ~3 rows visible with
  // scroll for the rest, fully under our control.
  function renderOnHandCell(item, entry){
    if(state.customOnHand[item.id]){
      return '<input class="cell-input" type="text" inputmode="decimal" pattern="[0-9]*\.?[0-9]*" placeholder="0" '+
        'value="'+entry.onHand+'" data-action="input-onhand" data-item="'+item.id+'">';
    }
    var isOpen = state.openOnHandPicker === item.id;
    var isFraction = isBoxFractionItem(item);
    var displayVal = entry.onHand === "" ? "–" : (isFraction ? fmtBoxFraction(parseFloat(entry.onHand)) : fmt(parseFloat(entry.onHand)));
    var opts = onHandOptions(item, entry.onHand);
    var numericOptionsHtml = opts.map(function(o){
      return '<button class="onhand-option'+(String(o)===String(entry.onHand)?' active':'')+'" '+
        'data-action="pick-onhand" data-item="'+item.id+'" data-value="'+o+'">'+(isFraction ? fmtBoxFraction(o) : fmt(o))+'</button>';
    }).join("");
    // Pinned above the scrollable numeric list, not after it -- for an item
    // whose real count regularly runs past the quick-pick range (a case of
    // boxes of milk, etc.), manual entry used to mean scrolling past 0-10
    // to reach it every time. Now it's always one tap away regardless.
    var otherBtn = '<button class="onhand-option" data-action="pick-onhand-other" data-item="'+item.id+'">Other…</button>';

    return (
      '<div class="onhand-picker">'+
        '<button class="cell-input onhand-trigger" data-action="toggle-onhand-picker" data-item="'+item.id+'">'+displayVal+'</button>'+
        (isOpen ? '<div class="onhand-dropdown">'+otherBtn+'<div class="onhand-dropdown-scroll">'+numericOptionsHtml+'</div></div>' : '')+
      '</div>'
    );
  }

  function renderItemCard(item, entry){
    var par = parFor(item, state.cycle);
    var dotClass = entry.skipped ? "skipped" : (isTouched(entry) ? "done" : "");
    var note = packNote(item, entry);
    var calc = liveCalc(item, entry);

    var noteParts = [];
    if(calc) noteParts.push('<span>≈ '+calc+'</span>');
    if(note) noteParts.push('<span'+(note.warn?' class="note-warn"':'')+'>📦 '+escHtml(note.text)+'</span>');
    if(entry.manualOrder) noteParts.push('<button class="reset-link" data-action="reset-auto" data-item="'+item.id+'">↺ reset to par − on hand</button>');
    var noteLine = noteParts.length ? '<div class="row-note">'+noteParts.join('')+'</div>' : '';
    var infoOpen = !!state.expandedInfo[item.id];
    var infoPanel = infoOpen ? renderInfoPanel(item) : "";

    return (
      '<div class="item-row-wrap '+(entry.skipped?'is-skipped':'')+'" data-item="'+item.id+'">'+
        '<div class="item-row row-grid">'+
          '<span class="status-dot '+dotClass+'"></span>'+
          '<div class="row-name">'+
            '<button class="item-name" data-action="toggle-info" data-item="'+item.id+'">'+escHtml(item.name)+
              '<span class="info-caret">'+(infoOpen?"▾":"ⓘ")+'</span></button>'+
            (item.nameEs ? '<div class="name-es-line">'+escHtml(item.nameEs)+'</div>' : '')+
            '<div class="row-hint">Par ('+cycleLabel(state.cycle)+'): '+(isBoxFractionItem(item)?fmtBoxFraction(par):fmt(par))+' '+escHtml(item.unit)+
              (packSummary(item) ? ' <b class="pack-hint">· '+escHtml(packSummary(item))+'</b>' : '')+
              (contentsSummary(item) ? ' <b class="pack-hint">· '+escHtml(contentsSummary(item))+'</b>' : '')+
              (item.placeholder ? ' <span class="est-badge" title="No par was given in the source sheet — this is a guess, edit it on Item Info">est.</span>' : '')+
              (item.category ? ' <span class="row-category">· '+escHtml(item.category)+'</span>' : '')+
            '</div>'+
            (item.staffNote ? '<div class="staff-note">📝 '+escHtml(item.staffNote)+'</div>' : '')+
          '</div>'+
          '<div class="cell-wrap">'+renderOnHandCell(item, entry)+'<span class="cell-unit">'+escHtml(primaryUnitWord(item.unit))+'</span></div>'+
          '<div class="cell-wrap"><input class="cell-input order" type="text" inputmode="decimal" pattern="[0-9]*\.?[0-9]*" placeholder="0" '+
            'value="'+escHtml(entry.order)+'" data-action="input-order" data-item="'+item.id+'">'+
            (entry.manualOrder ? '<span class="manual-dot" title="manually entered"></span>' : '')+
            '<span class="cell-unit">'+escHtml(primaryUnitWord(item.unit))+'</span>'+
          '</div>'+
          '<button class="skip-btn '+(entry.skipped?'active':'')+'" data-action="toggle-skip" data-item="'+item.id+'">'+
            (entry.skipped ? "↺" : "Skip")+
          '</button>'+
        '</div>'+
        noteLine+
        infoPanel+
      '</div>'
    );
  }

  // Read-only reference panel — unit, box size, weight, and the derived
  // box weight — opened by tapping the item name, so staff can check
  // "how much is a box of this" without leaving the order list.
  function renderInfoPanel(item){
    var bw = boxWeight(item);
    return (
      '<div class="info-panel">'+
        '<div class="info-row"><span>Supplier</span><b>'+escHtml(item.supplier)+(item.category?' · '+escHtml(item.category):'')+'</b></div>'+
        '<div class="info-row"><span>Count in</span><b>'+escHtml(item.unit)+'</b></div>'+
        '<div class="info-row"><span>Supplier sells in</span><b>'+(hasActivePack(item) ? escHtml(packWord(item, 2)+" of "+fmt(item.unitsPerBox)+" "+item.unit) : "same as counted")+'</b></div>'+
        '<div class="info-row"><span>What\'s inside</span><b>'+escHtml(item.contents || "—")+'</b></div>'+
        '<div class="info-row"><span>Weight / unit</span><b>'+(item.weightPerUnit==null ? "—" : fmt(item.weightPerUnit)+" g")+'</b></div>'+
        '<div class="info-row"><span>'+packWeightLabel(item)+'</span><b>'+(bw==null ? "—" : fmt(bw)+" g")+'</b></div>'+
        '<button class="info-edit-link" data-action="edit-in-catalog" data-item="'+item.id+'">Edit these on Item Info →</button>'+
      '</div>'
    );
  }

  function renderHaveOrderInfoSheet(){
    return (
      '<div class="overlay" data-action="close-have-order-info">'+
        '<div class="sheet" data-action="noop">'+
          '<h3>What do Have and Order mean?</h3>'+
          '<p><b>Have</b> — how many you have in stock right now, before ordering.<br>'+
            '<i>Tienes</i> — cuántos tienes en stock ahora mismo, antes de pedir.</p>'+
          '<p><b>Order</b> — how many to order. This is what actually gets sent to the supplier.<br>'+
            '<i>Pedir</i> — cuántos pedir. Esto es lo que se envía al proveedor.</p>'+
          '<div class="sheet-actions">'+
            '<button class="btn-primary" data-action="close-have-order-info">Got it</button>'+
          '</div>'+
        '</div>'+
      '</div>'
    );
  }

  // "?" guide for someone new: walks through every part of the order
  // screen, top to bottom, in English + Spanish (same pairing as the
  // Have/Order explainer). The little dots/badges are the real elements,
  // so what's described here looks exactly like what's on the list.
  function renderGuideSheet(){
    function item(icon, en, es){
      return (
        '<div class="guide-item">'+
          '<span class="guide-icon">'+icon+'</span>'+
          '<p>'+en+'<br><i>'+es+'</i></p>'+
        '</div>'
      );
    }
    return (
      '<div class="overlay" data-action="close-guide">'+
        '<div class="sheet guide-sheet" data-action="noop">'+
          '<h3>How this list works</h3>'+
          '<p class="guide-intro">Go down the list, count what\'s on the shelf, and the app works out what to order.<br>'+
            '<i>Recorre la lista, cuenta lo que hay en el estante y la app calcula qué pedir.</i></p>'+

          '<h4>At the top · Arriba</h4>'+
          item('📖', '<b>Catalog</b> — every item, with its par and details.', '<b>Catálogo</b> — todos los productos, con su par y detalles.')+
          item('🕑', '<b>History</b> — lists already sent, by month.', '<b>Historial</b> — listas ya enviadas, por mes.')+
          item('⚙', '<b>Settings</b> — staff names and locations.', '<b>Ajustes</b> — nombres del personal y locales.')+
          item('⇄', '<b>Switch</b> — change location, Kitchen/Bar, or your name.', '<b>Cambiar</b> — cambia de local, Cocina/Bar o tu nombre.')+
          item('📅', '<b>Order day</b> (Wed / Sun…) — pick the order you\'re doing. Each day has its own targets.', '<b>Día de pedido</b> (Mié / Dom…) — elige el pedido que haces. Cada día tiene sus propias cantidades.')+
          item('👁', '<b>Show only unreviewed</b> — hides what you\'ve already done.', '<b>Mostrar solo pendientes</b> — oculta lo que ya hiciste.')+

          '<h4>Each item · Cada producto</h4>'+
          item('<span class="status-dot"></span>', 'Grey dot — not done yet.', 'Punto gris — todavía no hecho.')+
          item('<span class="status-dot done"></span>', 'Green dot — counted.', 'Punto verde — contado.')+
          item('<span class="status-dot skipped"></span>', 'Skipped — not ordering it this time.', 'Saltado — no se pide esta vez.')+
          item('ⓘ', 'Tap the <b>name</b> to see how it comes (box size, weight…).', 'Toca el <b>nombre</b> para ver cómo viene (caja, peso…).')+
          item('🎯', '<b>Par</b> — how much we want on the shelf after the delivery.', '<b>Par</b> — cuánto queremos en el estante después de la entrega.')+
          item('<span class="est-badge">est.</span>', 'The par is a guess — check it if it looks wrong.', 'El par es aproximado — revísalo si parece raro.')+
          item('🔢', '<b>Have</b> — count what\'s there now and pick the number.', '<b>Tienes</b> — cuenta lo que hay ahora y elige el número.')+
          item('🛒', '<b>Order</b> — filled in for you (par − have). You can change it.', '<b>Pedir</b> — se rellena solo (par − tienes). Puedes cambiarlo.')+
          item('<span class="guide-manual-dot"></span>', 'Blue dot — you changed the order by hand. “↺ reset” puts it back.', 'Punto azul — cambiaste el pedido a mano. “↺ reset” lo devuelve.')+
          item('<span class="guide-chip">Skip</span>', 'Not ordering this item today. Tap ↺ to undo.', 'No se pide hoy. Toca ↺ para deshacer.')+

          '<h4>Suppliers · Proveedores</h4>'+
          item('▾', 'Items are grouped by supplier. Tap the name to fold the group.', 'Los productos van por proveedor. Toca el nombre para plegar el grupo.')+
          item('<span class="guide-chip">Skip rest</span>', 'Skips everything left in that supplier.', 'Salta todo lo que queda de ese proveedor.')+

          '<h4>When you\'re done · Al terminar</h4>'+
          item('🖨', '<b>Preview list</b> — check the order, then tap <b>Submit list</b>.', '<b>Ver lista</b> — revisa el pedido y toca <b>Submit list</b> para enviarlo.')+

          '<div class="sheet-actions">'+
            '<button class="btn-primary" data-action="close-guide">Got it · Entendido</button>'+
          '</div>'+
        '</div>'+
      '</div>'
    );
  }

  function renderConfirmSheet(items){
    var count = items.length;
    var rows = items.map(function(i){
      return '<button class="untouched-row" data-action="jump-to-untouched" data-item="'+i.id+'">'+
        escHtml(i.name)+(i.nameEs ? ' <span class="untouched-es">· '+escHtml(i.nameEs)+'</span>' : '')+
      '</button>';
    }).join("");
    return (
      '<div class="overlay" data-action="dismiss-overlay">'+
        '<div class="sheet" data-action="noop">'+
          '<h3>Submit this list?</h3>'+
          '<p>'+count+' item'+(count===1?'':'s')+' on this list '+(count===1?'hasn\'t':'haven\'t')+' been entered or skipped yet. Tap one below to jump straight to it, or submit anyway.</p>'+
          '<div class="untouched-list">'+rows+'</div>'+
          '<div class="sheet-actions">'+
            '<button class="btn-ghost" data-action="cancel-submit">Keep working</button>'+
            '<button class="btn-primary" data-action="confirm-submit">Submit anyway</button>'+
          '</div>'+
        '</div>'+
      '</div>'
    );
  }

  function renderResetConfirmSheet(){
    return (
      '<div class="overlay" data-action="dismiss-reset">'+
        '<div class="sheet" data-action="noop">'+
          '<h3>Reset this device?</h3>'+
          '<p>This clears everything saved in this browser — every in-progress list, your submission '+
            'history, and any catalog edits you made here. It brings the app back to a fresh install. '+
            'This can\'t be undone.</p>'+
          '<div class="sheet-actions">'+
            '<button class="btn-ghost" data-action="dismiss-reset">Cancel</button>'+
            '<button class="btn-primary" data-action="confirm-reset">Reset everything</button>'+
          '</div>'+
        '</div>'+
      '</div>'
    );
  }

  // Wipes every bonita_ol_* key regardless of exact naming (session keys are
  // per store+cycle) so this stays correct even as new keys get added later.
  function resetEverything(){
    var keysToRemove = [];
    for(var i=0;i<localStorage.length;i++){
      var k = localStorage.key(i);
      if(k && k.indexOf("bonita_ol_") === 0) keysToRemove.push(k);
    }
    keysToRemove.forEach(function(k){ try{ localStorage.removeItem(k); }catch(e){} });

    // Local wipe alone isn't enough: this device's private cloud backup
    // (submissions, in-progress sessions) would otherwise restore itself
    // right back on the very next load. Deliberately NOT touching
    // shared_catalog here -- that's shared data, not this device's own,
    // and should survive a per-device reset.
    function finishReset(){
      try{ location.reload(); }catch(e){}
      // Fallback in case a full reload gets blocked by the viewer sandbox
      // (window.print() was, once) - the data is already wiped either way,
      // so re-seed in memory and jump back to the start so it's visible too.
      catalog = defaultCatalog();
      state.store = null; state.staffName = null; state.lastSubmission = null;
      state.expandedInfo = {}; state.customOnHand = {}; state.openOnHandPicker = null;
      state.confirmResetOpen = false; state.confirmSubmitOpen = false; state.printData = null;
      state.screen = "store";
      render();
    }

    if(isFirebaseConfigured() && cloudReady && cloudUid){
      // Wait for the delete to actually go out before reloading -- an
      // in-flight request can get cancelled by the page unload otherwise.
      firebase.firestore().collection("users").doc(cloudUid).delete()
        .then(finishReset).catch(finishReset);
    } else {
      finishReset();
    }
  }

  /* ============================= SCREEN 5: ITEM INFO ============================= */

  function renderItemInfo(){
    // Always scoped to one store — a combined view made same-named items
    // (Eggs, Garlic, Chicken...) show up twice with only a small store
    // label to tell them apart, which read as confusing duplicates.
    var filter = state.itemInfoFilter || state.store || STORES[0].id;
    var items = catalog.filter(function(i){ return i.store===filter; });
    items = items.filter(function(i){ return matchesSearch(i, state.itemInfoSearch); });
    var groups = groupBySupplier(items);
    // Bar reorders independently from food, and never interleaves with
    // it, so each gets its own little section with its own Reorder button.
    function renderInfoSection(g, sectionItems, section, label){
      var gs = escHtml(g.supplier);
      var isReordering = state.reorderSupplier === g.supplier && state.reorderSection === section;
      var reorderBtn = '<button class="reorder-btn" data-action="'+(isReordering?"exit-reorder":"enter-reorder")+'" data-supplier="'+gs+'" data-section="'+section+'">'+
        (isReordering ? "Done" : "⇅ Reorder") + '</button>';
      var bodyHtml;
      if(isReordering){
        bodyHtml = '<p class="reorder-hint">Drag items into the order you actually walk past them — this ignores category, since your shelves don\'t.</p>'+
          '<div class="reorder-list">'+
            sectionItems.map(function(item){
              return '<div class="reorder-row" data-item="'+item.id+'">'+
                '<span class="drag-handle">⠿</span>'+
                '<span class="reorder-name">'+escHtml(item.name)+(item.category ? ' <span class="reorder-category">· '+escHtml(item.category)+'</span>' : '')+'</span>'+
              '</div>';
            }).join("")+
          '</div>';
      } else {
        bodyHtml = sectionItems.map(renderCatalogCard).join("");
      }
      return (
        '<div class="'+(label ? 'bar-section' : '')+'">'+
          '<div class="section-head">'+(label ? '<span class="bar-section-label">'+label+'</span>' : '')+reorderBtn+'</div>'+
          bodyHtml+
        '</div>'
      );
    }
    var groupsHtml = groups.map(function(g){
      var foodHtml = g.items.length ? renderInfoSection(g, g.items, "food", null) : "";
      var barHtml = g.barItems.length ? renderInfoSection(g, g.barItems, "bar", "🍹 Bar") : "";
      return '<div class="supplier-group"><div class="supplier-head"><h2>'+escHtml(g.supplier)+'</h2></div>'+
        foodHtml+
        barHtml+
      '</div>';
    }).join("");
    if(items.length === 0){
      groupsHtml = '<div class="empty-search">No items match "'+escHtml(state.itemInfoSearch)+'".</div>';
    }
    var filterStoreName = STORES.filter(function(s){return s.id===filter;})[0].name;

    return (
      '<div class="app-header">'+
        '<div class="row1">'+
          '<div class="identity"><span class="store">Item Catalog — '+escHtml(filterStoreName)+'</span><span class="staff">unit, box size &amp; par targets</span></div>'+
          '<div class="header-actions"><button class="icon-btn" data-action="close-item-info">✕</button></div>'+
        '</div>'+
        '<div class="search-row">'+
          '<input type="text" class="search-input" placeholder="Search items…" value="'+escHtml(state.itemInfoSearch)+'" data-action="search-catalog">'+
          (state.itemInfoSearch ? '<button class="search-clear" data-action="clear-catalog-search" title="Clear search">✕</button>' : '')+
        '</div>'+
      '</div>'+
      '<div class="filter-tabs">'+
        STORES.map(function(s){
          return '<button class="'+(filter===s.id?'active':'')+'" data-action="filter-catalog" data-filter="'+s.id+'">'+escHtml(s.name)+'</button>';
        }).join("")+
      '</div>'+
      '<div class="list-body" style="padding-bottom:40px;">'+groupsHtml+'</div>'+
      '<div class="footer-links">'+
        '<button class="link-btn" data-action="request-add-item">+ Add item</button>'+
        '<button class="link-btn" data-action="reset-catalog">Reset catalog to defaults</button>'+
      '</div>'+
      (state.confirmDeleteItem ? renderDeleteItemSheet(state.confirmDeleteItem) : "")+
      (state.addItemOpen ? renderAddItemSheet(filter) : "")
    );
  }

  function renderCatalogCard(item){
    var storeName = STORES.filter(function(s){return s.id===item.store;})[0].name;
    // A pack type picked but size not typed yet still shows the size input.
    var hasPack = !!(item.unitsPerBox || item.packType);
    return (
      '<div class="catalog-card" data-item="'+item.id+'">'+
        '<div class="head"><div><div class="item-name">'+escHtml(item.name)+'<span class="type-chip">'+escHtml(item.unit)+'</span>'+
          (item.placeholder ? '<span class="est-badge" title="No par was given in the source sheet">est.</span>' : '')+'</div>'+
          (item.nameEs ? '<div class="name-es">'+escHtml(item.nameEs)+'</div>' : '')+
          '<div class="store-tag">'+escHtml(storeName)+' · '+escHtml(item.supplier)+(item.category?' · '+escHtml(item.category):'')+'</div></div>'+
          '<span class="saved-flash" data-role="saved-flash">saved</span></div>'+
        '<div class="catalog-fields">'+
          '<div class="field"><label>Name</label><input type="text" value="'+escHtml(item.name)+'" data-action="edit-name" data-item="'+item.id+'"></div>'+
          '<div class="field"><label>Name (ES)</label><input type="text" placeholder="—" value="'+escHtml(item.nameEs||"")+'" data-action="edit-name-es" data-item="'+item.id+'"></div>'+
          '<div class="field"><label>Count in</label><input type="text" placeholder="—" value="'+escHtml(item.unit)+'" data-action="edit-unit" data-item="'+item.id+'"></div>'+
          '<div class="field"><label>Weight / unit (g)</label><input type="text" inputmode="decimal" pattern="[0-9]*\.?[0-9]*" placeholder="—" value="'+(item.weightPerUnit==null?"":item.weightPerUnit)+'" data-action="edit-weight-per-unit" data-item="'+item.id+'"></div>'+
          '<div class="field field-wide"><label>Supplier only sells in</label><div class="pack-inputs">'+
            '<select data-action="edit-pack-type" data-item="'+item.id+'">'+
              '<option value=""'+(hasPack?'':' selected')+'>same as counted</option>'+
              PACK_TYPES.map(function(t){
                return '<option value="'+t.id+'"'+(hasPack && packTypeOf(item).id===t.id?' selected':'')+'>'+t.many+'</option>';
              }).join("")+
            '</select>'+
            (hasPack ?
              '<span>of</span><input type="text" inputmode="decimal" pattern="[0-9]*\.?[0-9]*" placeholder="?" value="'+(item.unitsPerBox==null?"":item.unitsPerBox)+'" data-action="edit-units-per-box" data-item="'+item.id+'">'+
              '<span data-role="pack-unit">'+escHtml(item.unit)+'</span>'
            : '')+
          '</div>'+
          '<div class="pack-clash" data-role="pack-clash"'+(packClash(item)?'':' hidden')+'>'+packClashText(item)+'</div>'+
          '<div class="settings-hint pack-help">Only if you count something smaller than they sell — e.g. count cans, but tuna only comes in boxes of 10.</div>'+
          '</div>'+
          '<div class="field field-wide"><label>What\'s inside (info only)</label><input type="text" placeholder="e.g. 2 bags of 2.5 kg" value="'+escHtml(item.contents||"")+'" data-action="edit-contents" data-item="'+item.id+'"></div>'+
          '<div class="field field-wide"><label>Note for staff</label><input type="text" placeholder="e.g. order BAGS, not boxes" value="'+escHtml(item.staffNote||"")+'" data-action="edit-staff-note" data-item="'+item.id+'"></div>'+
          '<label class="field-checkbox"><input type="checkbox" data-action="toggle-box-fraction" data-item="'+item.id+'"'+(item.trackAsBoxFraction?' checked':'')+'> Track by box fraction</label>'+
          '<div class="field"><label>Supplier</label><select data-action="edit-supplier" data-item="'+item.id+'">'+
            suppliersForStore(item.store).map(function(s){
              return '<option value="'+escHtml(s)+'"'+(s===item.supplier?' selected':'')+'>'+escHtml(s)+'</option>';
            }).join("")+
          '</select></div>'+
        '</div>'+
        '<div class="par-row">'+
          cyclesForItem(item).map(function(c){
            return '<div class="field"><label>Par ('+cycleLabel(c)+')</label><input type="text" inputmode="decimal" pattern="[0-9]*\.?[0-9]*" value="'+parFor(item, c)+'" data-action="edit-par" data-cycle="'+c+'" data-item="'+item.id+'"></div>';
          }).join("")+
        '</div>'+
        '<div class="box-weight" data-role="box-weight">'+packWeightText(item)+'</div>'+
        '<button class="settings-remove-btn" style="margin-top:8px" data-action="request-delete-item" data-item="'+item.id+'">Delete item</button>'+
      '</div>'
    );
  }

  function renderDeleteItemSheet(itemId){
    var item = catalog.filter(function(i){ return i.id === itemId; })[0];
    if(!item) return "";
    return (
      '<div class="overlay" data-action="cancel-delete-item">'+
        '<div class="sheet" data-action="noop">'+
          '<h3>Delete this item?</h3>'+
          '<p>"'+escHtml(item.name)+'" will be removed from the catalog for every device. This can\'t be undone from here.</p>'+
          '<div class="sheet-actions">'+
            '<button class="btn-ghost" data-action="cancel-delete-item">Cancel</button>'+
            '<button class="btn-primary" style="background:var(--danger); border-color:var(--danger)" data-action="confirm-delete-item" data-item="'+item.id+'">Delete</button>'+
          '</div>'+
        '</div>'+
      '</div>'
    );
  }

  // Par defaults to 0/0 (placeholder:true, like a source-sheet gap) --
  // everything else about the item is filled in afterward via the normal
  // field edits, same screen, no separate "finish setting it up" step.
  function renderAddItemSheet(store){
    var suppliers = suppliersForStore(store);
    return (
      '<div class="overlay" data-action="cancel-add-item">'+
        '<div class="sheet" data-action="noop">'+
          '<h3>Add an item</h3>'+
          '<div class="catalog-fields" style="margin-bottom:4px">'+
            '<div class="field"><label>Name</label><input type="text" data-role="add-item-name" placeholder="e.g. Paper Towels"></div>'+
            '<div class="field"><label>Name (ES)</label><input type="text" data-role="add-item-name-es" placeholder="—"></div>'+
            '<div class="field"><label>Unit</label><input type="text" data-role="add-item-unit" value="units"></div>'+
            '<div class="field"><label>Supplier</label><select data-role="add-item-supplier">'+
              suppliers.map(function(s){ return '<option value="'+escHtml(s)+'">'+escHtml(s)+'</option>'; }).join("")+
            '</select></div>'+
          '</div>'+
          '<label class="field-checkbox"><input type="checkbox" data-role="add-item-isbar"> This is a Bar item</label>'+
          '<p class="settings-hint">Par starts at 0 for both cycles — set the real numbers after adding, same as any other item.</p>'+
          '<div class="sheet-actions">'+
            '<button class="btn-ghost" data-action="cancel-add-item">Cancel</button>'+
            '<button class="btn-primary" data-action="confirm-add-item" data-store="'+store+'">Add item</button>'+
          '</div>'+
        '</div>'+
      '</div>'
    );
  }

  /* ============================= SUBMITTING SCREEN ============================= */

  // Shown while pushSharedSubmission() is still settling -- see submitList().
  function renderSubmitting(){
    return (
      '<div class="success-screen">'+
        '<div class="spinner"></div>'+
        '<h2>Saving your list…</h2>'+
        '<p>Hang on, making sure it\'s added to the shared history too.</p>'+
      '</div>'
    );
  }

  /* ============================= SUCCESS SCREEN ============================= */

  function renderSuccess(){
    var sub = state.lastSubmission;
    if(!sub) return "";
    // Often the same person does both lists -- one tap straight into the
    // other section's list, same store and name, no going back through
    // the pickers.
    var otherSection = sub.section === "bar" ? "kitchen" : "bar";
    var historyNote = "";
    if(state.historyWriteStatus === "pending") historyNote = '<p class="history-status">Adding to shared history…</p>';
    else if(state.historyWriteStatus === "ok") historyNote = '<p class="history-status ok">✓ Added to shared history</p>';
    else if(state.historyWriteStatus === "error") historyNote = '<p class="history-status error">⚠ Couldn\'t add to shared history: '+escHtml(state.historyWriteError||"unknown error")+' — still saved on this device</p>'+
      '<button class="link-btn" data-action="retry-shared-submission">↻ Try adding to shared history again</button>';
    else if(state.historyWriteStatus === "unavailable") historyNote = '<p class="history-status error">⚠ Not connected to the cloud right now — not added to shared history</p>'+
      '<button class="link-btn" data-action="retry-shared-submission">↻ Try adding to shared history again</button>';
    return (
      '<div class="success-screen">'+
        '<div class="check">✓</div>'+
        '<h2>List saved</h2>'+
        '<p><b>'+escHtml(sub.storeName)+' · '+sectionLabel(sub.section)+'</b> · '+cycleLabel(sub.cycle)+' cycle<br>'+escHtml(sub.date)+' · submitted by '+escHtml(sub.staffName)+'<br>'+escHtml(sub.itemCount)+' items on the list</p>'+
        historyNote+
        '<button class="submit-btn" style="max-width:260px" data-action="copy-order-success">📋 Copy order</button>'+
        '<div class="copy-flash" data-role="copy-flash" hidden></div>'+
        '<button class="preview-btn" style="max-width:260px" data-action="print-from-submission">🖨 View / print this order</button>'+
        '<button class="preview-btn other-section-btn" style="max-width:260px" data-action="do-other-section" data-section="'+otherSection+'">'+
          (otherSection === "bar" ? "🍹" : "🍳")+' Do the '+sectionLabel(otherSection)+' list too →</button>'+
        '<button class="link-btn" data-action="start-new">Start another list</button>'+
      '</div>'
    );
  }

  /* ============================= ORDER HISTORY (shared) ============================= */

  // Every submission everyone has ever made, read from a shared Firestore
  // collection (not the per-device backup doc) so this is genuinely shared
  // across whoever opens the app, not just a log of this one browser's own
  // submissions. Falls back to an empty/error state if Firebase isn't set
  // up or the read fails — there's no local-only fallback for this screen,
  // since "shared" is the whole point of it.
  function loadHistory(){
    state.historyItems = null; // loading
    state.historyError = false;
    if(!isFirebaseConfigured() || !cloudReady){
      state.historyItems = [];
      render();
      return;
    }
    // One month per page. Months are found from each order's "YYYY-MM-DD"
    // date string, so "older"/"newer" jump straight to the nearest month
    // that actually has orders instead of stepping through empty ones.
    var col = firebase.firestore().collection("shared_submissions");
    var token = state.historyLoadToken = (state.historyLoadToken || 0) + 1;
    var monthKeyOf = function(snap){ return snap.empty ? null : String(snap.docs[0].data().date || "").slice(0,7) || null; };
    var findMonth = state.historyMonth
      ? Promise.resolve(state.historyMonth)
      : col.orderBy("date", "desc").limit(1).get().then(monthKeyOf);
    findMonth
      .then(function(month){
        if(token !== state.historyLoadToken) return;
        if(!month){ state.historyItems = []; render(); return; }
        state.historyMonth = month;
        var start = month+"-01", end = nextMonthKey(month)+"-01";
        return Promise.all([
          col.where("date", ">=", start).where("date", "<", end).orderBy("date", "desc").get(),
          col.where("date", "<", start).orderBy("date", "desc").limit(1).get(),
          col.where("date", ">=", end).orderBy("date", "asc").limit(1).get()
        ]).then(function(res){
          if(token !== state.historyLoadToken) return;
          var stamp = function(s){ return s.submittedAt && s.submittedAt.toMillis ? s.submittedAt.toMillis() : 0; };
          state.historyItems = res[0].docs.map(function(doc){
            var data = doc.data();
            data.id = doc.id;
            return data;
          }).sort(function(a, b){
            // newest first: by day, then by exact send time within a day
            return a.date < b.date ? 1 : a.date > b.date ? -1 : stamp(b) - stamp(a);
          });
          state.historyOlder = monthKeyOf(res[1]);
          state.historyNewer = monthKeyOf(res[2]);
          render();
        });
      })
      .catch(function(){
        if(token !== state.historyLoadToken) return;
        state.historyItems = [];
        state.historyError = true;
        render();
      });
  }

  // "2026-12" -> "2027-01"
  function nextMonthKey(key){
    var parts = key.split("-");
    var y = parseInt(parts[0], 10), m = parseInt(parts[1], 10);
    return m === 12 ? (y+1)+"-01" : y+"-"+(m < 9 ? "0" : "")+(m+1);
  }

  // "2026-12" -> "December 2026". Parsed by hand rather than via Date so a
  // UTC-vs-local timezone shift can't push an order into the wrong month.
  function monthLabel(key){
    var names = ["January","February","March","April","May","June","July","August","September","October","November","December"];
    var parts = key.split("-");
    var mi = parseInt(parts[1], 10) - 1;
    return (names[mi] && parts[0]) ? names[mi]+" "+parts[0] : "Unknown date";
  }

  function renderHistory(){
    var body;
    var loaded = isFirebaseConfigured() && state.historyItems && !state.historyError;
    var items = loaded ? state.historyItems.filter(function(sub){
      return !state.historyFilter || (sub.store+"-"+sub.section) === state.historyFilter;
    }) : [];
    if(!isFirebaseConfigured()){
      body = '<div class="empty-search">Shared history needs the cloud connection set up first — see the README.</div>';
    } else if(state.historyItems === null){
      body = '<div class="empty-search">Loading…</div>';
    } else if(state.historyError){
      body = '<div class="empty-search">Couldn\'t load shared history right now. Check your connection and try again.</div>';
    } else if(state.historyItems.length === 0){
      body = '<div class="empty-search">No orders submitted yet.</div>';
    } else {
      var pager = function(){
        var btn = function(month, label, cls){
          return month
            ? '<button class="history-page-btn '+cls+'" data-action="history-month" data-month="'+escHtml(month)+'">'+label+'</button>'
            : '<span class="history-page-btn '+cls+' is-empty"></span>';
        };
        return (
          '<nav class="history-pager">'+
            btn(state.historyOlder, '‹ '+escHtml(monthLabel(state.historyOlder || "")), "older")+
            btn(state.historyNewer, escHtml(monthLabel(state.historyNewer || ""))+' ›', "newer")+
          '</nav>'
        );
      };
      var rows = items.length === 0
        ? '<div class="empty-search">No orders this month for this filter.</div>'
        : items.map(function(sub){
            return (
              '<button class="history-row" data-action="view-history-item" data-id="'+escHtml(sub.id)+'">'+
                '<span class="history-row-main">'+
                  '<b>'+escHtml(sub.storeName)+' · '+sectionLabel(sub.section)+' · '+cycleLabel(sub.cycle)+'</b>'+
                  '<span class="history-meta">'+escHtml(sub.date)+' · '+escHtml(sub.staffName)+' · '+escHtml(sub.itemCount)+' items</span>'+
                '</span>'+
                '<span class="history-chevron">›</span>'+
              '</button>'
            );
          }).join("");
      body = (
        '<section class="history-month">'+
          '<div class="history-month-head">'+
            '<h2>'+escHtml(monthLabel(state.historyMonth))+'</h2>'+
            '<span class="history-month-count">'+items.length+' order'+(items.length===1?'':'s')+'</span>'+
          '</div>'+
          rows+
        '</section>'+
        ((state.historyOlder || state.historyNewer) ? pager() : "")
      );
    }
    // Filter tabs only make sense once there's something to filter --
    // same filter-tabs pattern/styling as Item Catalog's store tabs.
    var filterTabs = loaded ? (
      '<div class="filter-tabs">'+
        '<button class="'+(!state.historyFilter?'active':'')+'" data-action="filter-history" data-filter="">All</button>'+
        STORES.map(function(s){
          return ["kitchen", "bar"].map(function(sec){
            var key = s.id+"-"+sec;
            return '<button class="'+(state.historyFilter===key?'active':'')+'" data-action="filter-history" data-filter="'+key+'">'+escHtml(s.name)+' · '+sectionLabel(sec)+'</button>';
          }).join("");
        }).join("")+
      '</div>'
    ) : "";
    return (
      '<div class="app-header">'+
        '<div class="row1">'+
          '<div class="identity"><span class="store">Order history</span><span class="staff">shared with everyone</span></div>'+
          '<div class="header-actions"><button class="icon-btn" data-action="close-history">✕</button></div>'+
        '</div>'+
        filterTabs+
      '</div>'+
      '<div class="list-body history-list">'+body+'</div>'
    );
  }

  // Convert a raw order quantity into what a manager actually asks the
  // supplier for: whole packs when a pack size is known ("2 bags", never a
  // fraction — you can't order half a bag), with the counted amount in
  // brackets so nobody wonders where "bags" came from. Otherwise the raw
  // quantity in whatever unit the item is counted in.
  function printQty(item, order){
    if(hasActivePack(item)){
      var packs = packsFor(item, order);
      return packs + " " + packWord(item, packs) + " (" + fmt(packs * item.unitsPerBox) + " " + item.unit + ")";
    }
    return fmt(order) + " " + item.unit;
  }

  function groupPrintLines(lines){
    var supplierOrder = [];
    var suppliers = {};
    lines.forEach(function(l){
      var s = l.item.supplier;
      if(!suppliers[s]){ suppliers[s] = []; supplierOrder.push(s); }
      suppliers[s].push(l);
    });
    supplierOrder.sort(function(a, b){
      var ia = SUPPLIER_ORDER.indexOf(a), ib = SUPPLIER_ORDER.indexOf(b);
      if(ia === -1) ia = SUPPLIER_ORDER.length;
      if(ib === -1) ib = SUPPLIER_ORDER.length;
      return ia - ib;
    });
    return supplierOrder.map(function(s){ return { supplier: s, lines: suppliers[s] }; });
  }

  // The printable order — what actually gets sent to/read by the manager.
  // Only items with something to order show up: no skipped items, nothing
  // at zero. window.print() (native browser/OS print, works on iPad/phone
  // as "Save as PDF" too) does the rest — no library, no server round trip.
  // Plain-text version of the order, for clipboard/share — window.print()
  // doesn't work inside the Artifact viewer's sandbox, so copy-and-paste
  // (into WhatsApp, email, Notes, whatever) is the reliable path here.
  function buildPrintText(d){
    var lines = [d.storeName+" ("+sectionLabel(d.section)+") — Order", cycleLabel(d.cycle)+" cycle · "+d.date+" · prepared by "+d.staffName, ""];
    // The note goes near the top, so whoever pastes this into the email to
    // the supplier sees it before the list.
    var note = (d.note || "").trim();
    if(note) lines.push("Note: "+note, "");
    var groups = groupPrintLines(d.items);
    if(groups.length === 0){
      lines.push("Nothing to order this cycle.");
    } else {
      groups.forEach(function(g){
        lines.push(g.supplier.toUpperCase());
        // English names only -- this goes to the supplier, and the Spanish
        // in brackets made every line twice as long to read.
        g.lines.forEach(function(l){
          lines.push("- "+l.item.name+": "+printQty(l.item, l.order));
        });
        lines.push("");
      });
    }
    return lines.join("\n").trim();
  }

  // Rebuilds the printData shape from a saved submission record, so both
  // "View / print this order" and "Copy order" on the success screen can
  // show the exact list that was submitted, not the (now-cleared) session.
  function printDataFromSubmission(sub){
    var subLines = sub.items.filter(function(i){
        var touched = i.skipped || i.onHand !== "";
        return touched && !i.skipped && (parseFloat(i.order)||0) > 0;
      })
      .map(function(i){ return { item: i, order: parseFloat(i.order) || 0 }; });
    return { storeName: sub.storeName, section: sub.section, cycle: sub.cycle, staffName: sub.staffName, date: sub.date, items: subLines, note: sub.note || "" };
  }

  // Shared clipboard-copy + flash-message behavior, used by the print
  // screen's "Copy order" and the success screen's "Copy order" alike.
  function copyOrderText(text){
    var flash = app.querySelector('[data-role="copy-flash"]');
    function showFlash(msg){
      if(!flash) return;
      flash.textContent = msg;
      flash.hidden = false;
      clearTimeout(flash._t);
      flash._t = setTimeout(function(){ flash.hidden = true; }, 3000);
    }
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).then(function(){
        showFlash("Copied — paste it into WhatsApp, email, or Notes.");
      }).catch(function(){
        showFlash("Couldn't copy automatically — tap-and-hold the list above to select and copy it manually.");
      });
    } else {
      showFlash("Copy isn't available here — tap-and-hold the list above to select and copy it manually.");
    }
  }

  function renderPrintView(){
    var d = state.printData;
    if(!d){
      return '<div class="centered-screen"><p>Nothing to show yet.</p><button class="link-btn" data-action="print-back">‹ Back</button></div>';
    }
    var groups = groupPrintLines(d.items);
    var groupsHtml = groups.map(function(g){
      var rows = g.lines.map(function(l){
        return (
          '<div class="print-row">'+
            '<span>'+escHtml(l.item.name)+(l.item.nameEs ? ' <i>('+escHtml(l.item.nameEs)+')</i>' : '')+'</span>'+
            '<b>'+escHtml(printQty(l.item, l.order))+'</b>'+
          '</div>'
        );
      }).join("");
      return '<div class="print-supplier"><h3>'+escHtml(g.supplier)+'</h3>'+rows+'</div>';
    }).join("");
    if(groups.length === 0) groupsHtml = '<p class="print-empty">Nothing to order this cycle.</p>';

    var canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";
    // Submitting is only offered from the pre-submission preview (reached
    // from the order screen) — once a list is already submitted (reached
    // from the success screen), there's nothing left to submit, just copy.
    var canSubmit = state.printReturnTo === "order";
    var confirmModal = "";
    if(canSubmit && state.confirmSubmitOpen){
      var liveItems = itemsForStore(state.store, state.section);
      var liveSession = loadSession(state.store, state.cycle, state.section);
      var untouchedItems = liveItems.filter(function(i){ return !isTouched(entryFor(liveSession,i)); });
      confirmModal = renderConfirmSheet(untouchedItems);
    }

    return (
      '<div class="print-page">'+
        '<div class="no-print top-actions">'+
          '<button class="icon-btn" data-action="print-back">‹</button>'+
          '<div class="top-actions-right">'+
            (canShare ? '<button class="preview-btn" data-action="share-order">Share…</button>' : '')+
            '<button class="preview-btn" data-action="copy-order">📋 Copy order</button>'+
            (canSubmit ? '<button class="submit-btn" data-action="request-submit">Submit list</button>' : '')+
          '</div>'+
        '</div>'+
        '<div class="no-print copy-flash" data-role="copy-flash" hidden>Copied — paste it into WhatsApp, email, or Notes.</div>'+
        '<div class="print-header">'+
          '<div class="wordmark">Bonita</div>'+
          '<h1>'+escHtml(d.storeName)+' ('+sectionLabel(d.section)+') — Order</h1>'+
          '<p>'+cycleLabel(d.cycle)+' cycle · '+escHtml(d.date)+' · prepared by '+escHtml(d.staffName)+'</p>'+
        '</div>'+
        // Before sending: an editable note box (kept out of the printout,
        // which shows the plain note instead). After sending: just the note.
        (canSubmit
          ? '<label class="no-print order-note">'+
              '<span class="order-note-label">Note for this order <i>(optional · opcional)</i></span>'+
              '<textarea class="order-note-input" rows="3" data-action="input-order-note" '+
                'placeholder="e.g. Deliver after 10am · Out of oat milk, ordered extra">'+escHtml(d.note || "")+'</textarea>'+
              '<span class="order-note-hint">Included when you copy or share the order.</span>'+
            '</label>'
          : '')+
        ((d.note || "").trim()
          ? '<div class="print-note'+(canSubmit ? ' print-only' : '')+'"><b>Note:</b> '+escHtml(d.note.trim())+'</div>'
          : '')+
        groupsHtml+
        '<p class="no-print print-hint">Can\'t copy? Just tap-and-hold on the list above to select and copy it manually.</p>'+
      '</div>'+
      confirmModal
    );
  }

  /* ============================= EVENTS ============================= */

  // The order note is typed without re-rendering (to keep the cursor), so
  // the printed copy of it would be stale -- rebuild just before printing.
  window.addEventListener("beforeprint", function(){
    if(state.screen === "print") render();
  });

  // Tapping into a Have/Order box with a value already in it (most often
  // "0") otherwise just drops the cursor at the end -- the next digit typed
  // appends instead of replacing ("0" + "2" = "02"), which is exactly what
  // tripped someone up on an iPad. Selecting the existing text on focus
  // means typing a fresh number always just replaces it, like tapping a
  // calculator field.
  app.addEventListener("focusin", function(e){
    var el = e.target;
    if(el.tagName === "INPUT" && el.classList.contains("cell-input")) el.select();
  });

  app.addEventListener("click", function(e){
    var el = e.target.closest("[data-action]");
    if(!el) return;
    var action = el.getAttribute("data-action");

    if(action === "pick-store"){
      state.store = el.getAttribute("data-store");
      go("section");
    }
    else if(action === "back-to-store"){
      state.store = null;
      state.section = null;
      go("store");
    }
    else if(action === "pick-section"){
      state.section = el.getAttribute("data-section");
      fitCycleToList();
      go("name");
    }
    else if(action === "back-to-section"){
      state.section = null;
      go("section");
    }
    else if(action === "pick-name"){
      state.staffName = el.getAttribute("data-name");
      go("order");
    }
    else if(action === "switch-user"){
      state.store = null; state.section = null; state.staffName = null; state.searchQuery = "";
      go("store");
    }
    else if(action === "set-cycle"){
      state.cycle = el.getAttribute("data-cycle");
      persistAppState();
      render();
    }
    else if(action === "toggle-supplier"){
      var supplierName = el.getAttribute("data-supplier");
      var supplierItems = itemsForStore(state.store, state.section).filter(function(i){ return i.supplier === supplierName; });
      var supplierSession = loadSession(state.store, state.cycle, state.section);
      var supplierRemaining = supplierItems.filter(function(i){ return !isTouched(entryFor(supplierSession,i)); }).length;
      var currentlyCollapsed = supplierCollapsed(supplierSession, supplierName, supplierRemaining);
      supplierSession.collapsed[supplierName] = !currentlyCollapsed;
      saveSession(state.store, state.cycle, state.section, supplierSession);
      render();
    }
    else if(action === "toggle-info"){
      var infoId = el.getAttribute("data-item");
      state.expandedInfo[infoId] = !state.expandedInfo[infoId];
      render();
    }
    else if(action === "edit-in-catalog"){
      var catalogItem = catalog.filter(function(i){return i.id===el.getAttribute("data-item");})[0];
      state.itemInfoSearch = catalogItem.name;
      state.itemInfoFilter = catalogItem.store;
      go("item-info");
    }
    else if(action === "toggle-onhand-picker"){
      var toggleId = el.getAttribute("data-item");
      state.openOnHandPicker = (state.openOnHandPicker === toggleId) ? null : toggleId;
      render();
    }
    else if(action === "pick-onhand"){
      var pickId = el.getAttribute("data-item");
      var pickItem = catalog.filter(function(i){return i.id===pickId;})[0];
      var pickSession = loadSession(state.store, state.cycle, state.section);
      var pickEntry = entryFor(pickSession, pickItem);
      pickEntry.onHand = el.getAttribute("data-value");
      if(pickEntry.skipped) pickEntry.skipped = false;
      recomputeOrder(pickEntry, pickItem);
      saveSession(state.store, state.cycle, state.section, pickSession);
      state.openOnHandPicker = null;
      render();
    }
    else if(action === "pick-onhand-other"){
      var otherId = el.getAttribute("data-item");
      state.customOnHand[otherId] = true;
      state.openOnHandPicker = null;
      render();
      var freshOtherInput = app.querySelector('.item-row-wrap[data-item="'+otherId+'"] [data-action="input-onhand"]');
      if(freshOtherInput) freshOtherInput.focus();
    }
    else if(action === "toggle-skip"){
      var id = el.getAttribute("data-item");
      var session = loadSession(state.store, state.cycle, state.section);
      var item = catalog.filter(function(i){return i.id===id;})[0];
      var entry = entryFor(session, item);
      entry.skipped = !entry.skipped;
      saveSession(state.store, state.cycle, state.section, session);
      render();
    }
    else if(action === "skip-section"){
      // Bulk-skip whatever's left for one supplier -- so no one has to tap
      // Skip on every single item by hand. Every item itemsForStore returns
      // already belongs to this session's section (kitchen or bar), so no
      // extra food/Bar filtering is needed here any more.
      var skSupplier = el.getAttribute("data-supplier");
      var skItems = itemsForStore(state.store, state.section).filter(function(i){
        return i.supplier === skSupplier;
      });
      var skSession = loadSession(state.store, state.cycle, state.section);
      skItems.forEach(function(item){
        var e = entryFor(skSession, item);
        if(!isTouched(e)) e.skipped = true;
      });
      saveSession(state.store, state.cycle, state.section, skSession);
      render();
    }
    else if(action === "unskip-section"){
      var unSupplier = el.getAttribute("data-supplier");
      var unItems = itemsForStore(state.store, state.section).filter(function(i){
        return i.supplier === unSupplier;
      });
      var unSession = loadSession(state.store, state.cycle, state.section);
      unItems.forEach(function(item){
        var e = entryFor(unSession, item);
        if(e.skipped) e.skipped = false;
      });
      saveSession(state.store, state.cycle, state.section, unSession);
      render();
    }
    else if(action === "reset-auto"){
      var id2 = el.getAttribute("data-item");
      var session2 = loadSession(state.store, state.cycle, state.section);
      var item2 = catalog.filter(function(i){return i.id===id2;})[0];
      var entry2 = entryFor(session2, item2);
      entry2.manualOrder = false;
      recomputeOrder(entry2, item2);
      saveSession(state.store, state.cycle, state.section, session2);
      render();
    }
    else if(action === "open-item-info"){
      state.itemInfoFilter = state.store;
      go("item-info");
    }
    else if(action === "close-item-info"){ go("order"); }
    else if(action === "filter-catalog"){
      state.itemInfoFilter = el.getAttribute("data-filter");
      persistAppState();
      render();
    }
    else if(action === "filter-history"){
      state.historyFilter = el.getAttribute("data-filter") || null;
      render();
    }
    else if(action === "clear-search"){
      state.searchQuery = "";
      render();
    }
    else if(action === "toggle-unreviewed-filter"){
      state.showOnlyUnreviewed = !state.showOnlyUnreviewed;
      render();
    }
    else if(action === "open-have-order-info"){
      state.haveOrderInfoOpen = true;
      render();
    }
    else if(action === "close-have-order-info"){
      state.haveOrderInfoOpen = false;
      render();
    }
    else if(action === "open-guide"){
      state.guideOpen = true;
      render();
    }
    else if(action === "close-guide"){
      state.guideOpen = false;
      render();
    }
    else if(action === "clear-catalog-search"){
      state.itemInfoSearch = "";
      render();
    }
    else if(action === "reset-catalog"){
      resetCatalogEdits();
      catalog = loadCatalog();
      render();
    }
    else if(action === "request-delete-item"){
      state.confirmDeleteItem = el.getAttribute("data-item");
      render();
    }
    else if(action === "cancel-delete-item"){
      state.confirmDeleteItem = null;
      render();
    }
    else if(action === "confirm-delete-item"){
      deleteCatalogItem(el.getAttribute("data-item"));
      state.confirmDeleteItem = null;
      catalog = loadCatalog();
      render();
    }
    else if(action === "request-add-item"){
      state.addItemOpen = true;
      render();
    }
    else if(action === "cancel-add-item"){
      state.addItemOpen = false;
      render();
    }
    else if(action === "confirm-add-item"){
      var newStore = el.getAttribute("data-store");
      var nameVal = (app.querySelector('[data-role="add-item-name"]').value || "").trim();
      if(!nameVal) return; // name is the one required field
      var nameEsVal = (app.querySelector('[data-role="add-item-name-es"]').value || "").trim();
      var unitVal = (app.querySelector('[data-role="add-item-unit"]').value || "").trim() || "units";
      var supplierVal = app.querySelector('[data-role="add-item-supplier"]').value;
      var isBarVal = app.querySelector('[data-role="add-item-isbar"]').checked;
      addCatalogItem({
        id: generateItemId(newStore, nameVal),
        store: newStore,
        supplier: supplierVal,
        category: isBarVal ? "Bar" : undefined,
        name: nameVal,
        nameEs: nameEsVal || null,
        unit: unitVal,
        unitsPerBox: null,
        weightPerUnit: null,
        parWed: 0,
        parSun: 0,
        placeholder: true
      });
      state.addItemOpen = false;
      catalog = loadCatalog();
      render();
    }
    else if(action === "fill-test-data" && TEST_MODE){
      // Testing convenience only: fills every untouched item with "0 on
      // hand" (full par ordered) so a full test submit doesn't require
      // tapping through the whole list by hand. Leaves anything already
      // entered or skipped alone.
      var fillItems = itemsForStore(state.store, state.section);
      var fillSession = loadSession(state.store, state.cycle, state.section);
      fillItems.forEach(function(item){
        var e = entryFor(fillSession, item);
        if(isTouched(e)) return;
        e.onHand = "0";
        recomputeOrder(e, item);
      });
      saveSession(state.store, state.cycle, state.section, fillSession);
      render();
    }
    else if(action === "preview-print"){
      var previewItems = itemsForStore(state.store, state.section);
      var previewSession = loadSession(state.store, state.cycle, state.section);
      var previewStoreName = STORES.filter(function(s){return s.id===state.store;})[0].name;
      var lines = [];
      previewItems.forEach(function(item){
        var e = entryFor(previewSession, item);
        // An untouched item still shows an auto-filled "par minus zero"
        // suggestion in its Order field — that was never actually reviewed,
        // so it must not appear as a real order. Only touched, unskipped,
        // non-zero items count.
        if(!isTouched(e) || e.skipped) return;
        var order = parseFloat(e.order) || 0;
        if(order <= 0) return;
        lines.push({ item: item, order: order });
      });
      state.printData = {
        storeName: previewStoreName, section: state.section, cycle: state.cycle, staffName: state.staffName,
        date: todayLocal(), items: lines, note: previewSession.note || ""
      };
      state.printReturnTo = "order";
      go("print");
    }
    else if(action === "print-from-submission"){
      state.printData = printDataFromSubmission(state.lastSubmission);
      state.printReturnTo = "success";
      go("print");
    }
    else if(action === "print-back"){
      go(state.printReturnTo || "order");
    }
    else if(action === "open-settings"){
      state.settingsReturnTo = state.screen;
      go("settings");
    }
    else if(action === "close-settings"){ go(state.settingsReturnTo || "store"); }
    else if(action === "open-history"){
      state.historyReturnTo = state.screen;
      state.historyMonth = null; // always open on the newest month
      state.historyItems = undefined; // force a fresh fetch each time, since others may have submitted since the last visit
      go("history");
    }
    else if(action === "history-month"){
      state.historyMonth = el.getAttribute("data-month");
      state.historyItems = undefined;
      window.scrollTo(0, 0);
      render();
    }
    else if(action === "close-history"){ go(state.historyReturnTo || "order"); }
    else if(action === "view-history-item"){
      var histSub = (state.historyItems || []).filter(function(s){ return s.id === el.getAttribute("data-id"); })[0];
      if(!histSub) return;
      state.printData = printDataFromSubmission(histSub);
      state.printReturnTo = "history";
      go("print");
    }
    else if(action === "enter-reorder"){
      // The reorder list always shows every item for this supplier+section,
      // so a stale search filter can't silently drop items out of the list
      // reorderSupplierItems() expects to see.
      state.itemInfoSearch = "";
      state.reorderSupplier = el.getAttribute("data-supplier");
      state.reorderSection = el.getAttribute("data-section");
      render();
    }
    else if(action === "exit-reorder"){
      state.reorderSupplier = null;
      state.reorderSection = null;
      render();
    }
    else if(action === "add-staff"){
      var addStore = el.getAttribute("data-store");
      var addSection = el.getAttribute("data-section");
      if(!STAFF[addStore]) STAFF[addStore] = { kitchen:[], bar:[] };
      if(!STAFF[addStore][addSection]) STAFF[addStore][addSection] = [];
      STAFF[addStore][addSection].push("New staff member");
      saveConfig({ stores: STORES, staff: STAFF });
      render();
      var newIdx = STAFF[addStore][addSection].length - 1;
      var freshNew = app.querySelector('[data-action="edit-staff-name"][data-store="'+addStore+'"][data-section="'+addSection+'"][data-index="'+newIdx+'"]');
      if(freshNew){ freshNew.focus(); freshNew.select(); }
    }
    else if(action === "remove-staff"){
      var rmStore = el.getAttribute("data-store");
      var rmSection = el.getAttribute("data-section");
      var rmIdx = parseInt(el.getAttribute("data-index"), 10);
      if(STAFF[rmStore] && STAFF[rmStore][rmSection]) STAFF[rmStore][rmSection].splice(rmIdx, 1);
      saveConfig({ stores: STORES, staff: STAFF });
      render();
    }
    else if(action === "request-reset"){
      state.confirmResetOpen = true;
      render();
    }
    else if(action === "dismiss-reset"){
      state.confirmResetOpen = false;
      render();
    }
    else if(action === "confirm-reset"){
      resetEverything();
    }
    else if(action === "copy-order"){
      copyOrderText(buildPrintText(state.printData));
    }
    else if(action === "copy-order-success"){
      copyOrderText(buildPrintText(printDataFromSubmission(state.lastSubmission)));
    }
    else if(action === "retry-shared-submission"){
      // The local copy is already safely saved (that happened synchronously
      // in submitList() before this ever ran) -- this only re-attempts the
      // shared Firestore write, using the same bounded wait/give-up logic.
      state.historyWriteStatus = "pending";
      render();
      pushSharedSubmission(state.lastSubmission, function(){ render(); });
    }
    else if(action === "share-order"){
      var shareText = buildPrintText(state.printData);
      navigator.share({ title: state.printData.storeName + " (" + sectionLabel(state.printData.section) + ") — Order", text: shareText }).catch(function(){});
    }
    else if(action === "request-submit"){
      var checkItems = itemsForStore(state.store, state.section);
      var checkSession = loadSession(state.store, state.cycle, state.section);
      var anyUntouched = checkItems.some(function(i){ return !isTouched(entryFor(checkSession,i)); });
      if(anyUntouched){
        state.confirmSubmitOpen = true;
        render();
      } else {
        submitList();
      }
    }
    else if(action === "cancel-submit" || action === "dismiss-overlay"){
      state.confirmSubmitOpen = false;
      render();
    }
    else if(action === "confirm-submit"){
      submitList();
    }
    else if(action === "jump-to-untouched"){
      // Expand that item's supplier group (it's often the reason it got
      // missed -- auto-collapsed once everything else in the group was
      // done) and scroll straight to it, instead of leaving someone to
      // hunt through a long, partly-collapsed list for a few stragglers.
      var jumpId = el.getAttribute("data-item");
      var jumpItem = catalog.filter(function(i){ return i.id === jumpId; })[0];
      state.confirmSubmitOpen = false;
      state.searchQuery = ""; // a leftover search filter could otherwise hide the very item we're jumping to
      if(jumpItem){
        var jumpSession = loadSession(state.store, state.cycle, state.section);
        if(!jumpSession.collapsed) jumpSession.collapsed = {};
        jumpSession.collapsed[jumpItem.supplier] = false;
        saveSession(state.store, state.cycle, state.section, jumpSession);
      }
      go("order");
      var freshRow = app.querySelector('[data-item="'+jumpId+'"]');
      if(freshRow){
        var contentTopPx = parseFloat(app.style.getPropertyValue("--content-top")) || 0;
        window.scrollBy(0, freshRow.getBoundingClientRect().top - contentTopPx - 12);
        freshRow.classList.add("jump-highlight");
        setTimeout(function(){ freshRow.classList.remove("jump-highlight"); }, 1400);
      }
    }
    else if(action === "start-new"){
      state.store = null; state.section = null; state.staffName = null; state.lastSubmission = null; state.searchQuery = "";
      go("store");
    }
    else if(action === "do-other-section"){
      // Store and name carry over (the name doesn't have to be on the other
      // section's roster). The cycle is re-fit, since the other list may
      // order on different days (DLC Bar: Tuesday).
      state.store = state.lastSubmission.store;
      state.section = el.getAttribute("data-section");
      state.lastSubmission = null; state.searchQuery = "";
      fitCycleToList();
      go("order");
    }
  });

  document.addEventListener("click", function(e){
    if(state.openOnHandPicker && !e.target.closest(".onhand-picker")){
      state.openOnHandPicker = null;
      render();
    }
  }, true);

  app.addEventListener("input", function(e){
    var el = e.target;
    var action = el.getAttribute("data-action");
    if(!action) return;

    // The order note is saved with the list's session (so it survives going
    // back to the list and returning) and cleared with it on submit. No
    // re-render, so typing never loses the cursor.
    if(action === "input-order-note"){
      var noteSession = loadSession(state.store, state.cycle, state.section);
      noteSession.note = el.value;
      saveSession(state.store, state.cycle, state.section, noteSession);
      if(state.printData) state.printData.note = el.value;
      return;
    }

    if(action === "search-query" || action === "search-catalog"){
      if(action === "search-query") state.searchQuery = el.value;
      else state.itemInfoSearch = el.value;
      var cursorPos = null;
      try{ cursorPos = el.selectionStart; }catch(err){}
      render();
      var fresh = app.querySelector('[data-action="'+action+'"]');
      if(fresh){
        fresh.focus();
        var pos = cursorPos == null ? fresh.value.length : Math.min(cursorPos, fresh.value.length);
        try{ fresh.setSelectionRange(pos, pos); }catch(err){}
      }
      return;
    }

    if(action === "edit-name" || action === "edit-name-es"){
      // Renaming changes the bold headline right above this input, which a
      // plain flashSaved() (no re-render, like edit-unit) would leave
      // stale -- so this does a full render instead, with the same
      // cursor-position preservation as the search inputs above so typing
      // doesn't feel like it's fighting you.
      var nameId = el.getAttribute("data-item");
      var nameItem = catalog.filter(function(i){return i.id===nameId;})[0];
      if(action === "edit-name"){
        nameItem.name = el.value;
        saveCatalogFieldEdit(nameItem.id, "name", nameItem.name);
      } else {
        nameItem.nameEs = el.value || null;
        saveCatalogFieldEdit(nameItem.id, "nameEs", nameItem.nameEs);
      }
      var namePos = null;
      try{ namePos = el.selectionStart; }catch(err){}
      render();
      var freshName = app.querySelector('.catalog-card[data-item="'+nameId+'"] [data-action="'+action+'"]');
      if(freshName){
        freshName.focus();
        var posN = namePos == null ? freshName.value.length : Math.min(namePos, freshName.value.length);
        try{ freshName.setSelectionRange(posN, posN); }catch(err){}
      }
      return;
    }

    if(action === "edit-store-name" || action === "edit-staff-name"){
      // Renaming a store also needs to live-update its heading in the
      // Staff section further down this same screen, so this is a full
      // render too, with the same cursor-position preservation.
      var cfgStore = el.getAttribute("data-store");
      var cfgSection = el.getAttribute("data-section");
      var cfgIndexAttr = el.getAttribute("data-index");
      if(action === "edit-store-name"){
        var storeObj = STORES.filter(function(s){return s.id===cfgStore;})[0];
        if(storeObj) storeObj.name = el.value;
      } else {
        var staffIdx = parseInt(cfgIndexAttr, 10);
        if(STAFF[cfgStore] && STAFF[cfgStore][cfgSection]) STAFF[cfgStore][cfgSection][staffIdx] = el.value;
      }
      saveConfig({ stores: STORES, staff: STAFF });
      var cfgPos = null;
      try{ cfgPos = el.selectionStart; }catch(err){}
      render();
      var cfgSelector = '[data-action="'+action+'"][data-store="'+cfgStore+'"]'+(cfgSection!=null ? '[data-section="'+cfgSection+'"]' : '')+(cfgIndexAttr!=null ? '[data-index="'+cfgIndexAttr+'"]' : '');
      var freshCfg = app.querySelector(cfgSelector);
      if(freshCfg){
        freshCfg.focus();
        var posCfg = cfgPos == null ? freshCfg.value.length : Math.min(cfgPos, freshCfg.value.length);
        try{ freshCfg.setSelectionRange(posCfg, posCfg); }catch(err){}
      }
      return;
    }

    var id = el.getAttribute("data-item");
    var session = loadSession(state.store, state.cycle, state.section);
    var item = catalog.filter(function(i){return i.id===id;})[0];

    if(action === "input-onhand"){
      var entry = entryFor(session, item);
      entry.onHand = el.value;
      if(entry.skipped && el.value !== "") entry.skipped = false;
      recomputeOrder(entry, item);
      saveSession(state.store, state.cycle, state.section, session);
      // update just this card's dependent bits without a full re-render jump on this field
      refreshCard(item, entry);
    }
    else if(action === "input-order"){
      var entry2 = entryFor(session, item);
      entry2.order = el.value;
      entry2.manualOrder = true;
      if(entry2.skipped && el.value !== "") entry2.skipped = false;
      saveSession(state.store, state.cycle, state.section, session);
      refreshCard(item, entry2);
    }
    else if(action === "edit-unit"){
      // Real source data has gaps (dashes on the paper sheet) — unit is
      // otherwise fixed at catalog-setup time, but needs to be fixable here
      // too so those gaps don't stay stuck forever.
      item.unit = el.value;
      saveCatalogFieldEdit(item.id, "unit", item.unit);
      var unitCard = el.closest(".catalog-card");
      var packUnit = unitCard && unitCard.querySelector('[data-role="pack-unit"]');
      if(packUnit) packUnit.textContent = item.unit;
      var clash = unitCard && unitCard.querySelector('[data-role="pack-clash"]');
      if(clash){ clash.hidden = !packClash(item); clash.textContent = packClashText(item); }
      flashSaved(el);
    }
    else if(action === "edit-contents"){
      item.contents = el.value.trim() || null;
      saveCatalogFieldEdit(item.id, "contents", item.contents);
      flashSaved(el);
    }
    else if(action === "edit-pack-type"){
      // "same as counted" means no pack conversion at all -- the size is
      // cleared too, otherwise the printed order would keep converting to
      // boxes behind the scenes. Re-render so the "of [N]" input shows/hides.
      if(el.value === ""){
        item.packType = null;
        item.unitsPerBox = null;
        saveCatalogFieldEdit(item.id, "packType", null);
        saveCatalogFieldEdit(item.id, "unitsPerBox", null);
      } else {
        item.packType = el.value;
        saveCatalogFieldEdit(item.id, "packType", item.packType);
      }
      render();
    }
    else if(action === "edit-staff-note"){
      item.staffNote = el.value.trim() || null;
      saveCatalogFieldEdit(item.id, "staffNote", item.staffNote);
      flashSaved(el);
    }
    else if(action === "edit-supplier"){
      // Changing supplier moves the item into a different group, so this
      // needs a full re-render (unlike the text fields, there's no
      // in-progress typing here to preserve focus for).
      item.supplier = el.value;
      saveCatalogFieldEdit(item.id, "supplier", item.supplier);
      render();
    }
    else if(action === "toggle-box-fraction"){
      // Changes which on-hand picker this item uses elsewhere in the app,
      // so a full re-render (not just this screen) is needed.
      item.trackAsBoxFraction = el.checked;
      saveCatalogFieldEdit(item.id, "trackAsBoxFraction", item.trackAsBoxFraction);
      render();
    }
    else if(action === "edit-units-per-box" || action === "edit-weight-per-unit"){
      // Blank means "not applicable" (null), not zero — zero would wrongly
      // switch on rounding / weight-calc logic that reads these as set.
      var raw = el.value.trim();
      var parsed = raw === "" ? null : (parseFloat(raw) || 0);
      var field = action === "edit-units-per-box" ? "unitsPerBox" : "weightPerUnit";
      item[field] = parsed;
      saveCatalogFieldEdit(item.id, field, parsed);
      flashSaved(el);
      updateBoxWeight(item);
    }
    else if(action === "edit-par"){
      var editedPar = parField(el.getAttribute("data-cycle"));
      item[editedPar] = parseFloat(el.value) || 0;
      saveCatalogFieldEdit(item.id, editedPar, item[editedPar]);
      // A real edit means this is no longer an invented placeholder par.
      if(item.placeholder){
        item.placeholder = false;
        saveCatalogFieldEdit(item.id, "placeholder", false);
        var badge = el.closest(".catalog-card") && el.closest(".catalog-card").querySelector(".est-badge");
        if(badge) badge.remove();
      }
      flashSaved(el);
    }
  });

  function packClashText(item){
    var t = packTypeOf(item);
    return "⚠ You already count in " + t.many + " — set this to \"same as counted\" and use \"What's inside\" instead.";
  }

  function packWeightLabel(item){
    return (item.unitsPerBox || item.packType ? capitalize(packWord(item, 1)) : "Pack") + " weight";
  }
  function packWeightText(item){
    var bw = boxWeight(item);
    return packWeightLabel(item) + ": " + (bw == null ? "—" : fmt(bw) + " g");
  }

  function updateBoxWeight(item){
    var card = app.querySelector('.catalog-card[data-item="'+item.id+'"]');
    if(!card) return;
    var el = card.querySelector('[data-role="box-weight"]');
    if(!el) return;
    el.textContent = packWeightText(item);
  }

  function flashSaved(inputEl){
    var card = inputEl.closest(".catalog-card");
    if(!card) return;
    var flash = card.querySelector('[data-role="saved-flash"]');
    if(!flash) return;
    flash.classList.add("show");
    clearTimeout(flash._t);
    flash._t = setTimeout(function(){ flash.classList.remove("show"); }, 900);
  }

  // Re-render just the touched card's HTML (progress header still needs a
  // full render, but we avoid stealing input focus on every keystroke by
  // only swapping the one card + header stats). Whichever field the person
  // is actively typing in — "you have" or "order" — keeps focus and cursor
  // position across the swap.
  function refreshCard(item, entry){
    var items = itemsForStore(state.store, state.section);
    var session = loadSession(state.store, state.cycle, state.section);

    // If this edit just finished the last item in its supplier group and
    // that group is about to auto-collapse, the row (and its siblings) are
    // leaving the DOM entirely — a targeted patch can't express that, so
    // fall back to a full render for this one edit.
    var supplierItems = items.filter(function(i){ return i.supplier === item.supplier; });
    var supplierRemaining = supplierItems.filter(function(i){ return !isTouched(entryFor(session,i)); }).length;
    var willCollapse = !state.searchQuery && supplierCollapsed(session, item.supplier, supplierRemaining);
    var alreadyCollapsed = !app.querySelector('.item-row-wrap[data-item="'+item.id+'"]');
    if(willCollapse && !alreadyCollapsed){
      render();
      return;
    }

    var progressWrap = app.querySelector(".progress-line");
    var touchedCount = items.filter(function(i){ return isTouched(entryFor(session,i)); }).length;
    var pct = items.length ? Math.round((touchedCount/items.length)*100) : 0;
    if(progressWrap){
      progressWrap.querySelector(".num").textContent = touchedCount + " of " + items.length + " reviewed";
      progressWrap.querySelector(".progress-bar > i").style.width = pct + "%";
    }

    var card = app.querySelector('.item-row-wrap[data-item="'+item.id+'"]');
    if(!card) return;
    var active = document.activeElement;
    var focusedAction = null, cursorPos = null;
    if(active && card.contains(active) && active.tagName === "INPUT"){
      focusedAction = active.getAttribute("data-action");
      try{ cursorPos = active.selectionStart; }catch(err){ cursorPos = null; }
    }
    var newHtml = renderItemCard(item, entry);
    var temp = document.createElement("div");
    temp.innerHTML = newHtml;
    var newCard = temp.firstChild;
    card.parentNode.replaceChild(newCard, card);
    if(focusedAction){
      var input = newCard.querySelector('[data-action="'+focusedAction+'"]');
      if(input){
        input.focus();
        var pos = cursorPos == null ? input.value.length : Math.min(cursorPos, input.value.length);
        try{ input.setSelectionRange(pos, pos); }catch(err){}
      }
    }
    // supplier "left" counter
    var group = newCard.closest(".supplier-group");
    if(group){
      var supplierName = item.supplier;
      var groupItems = items.filter(function(i){ return i.supplier === supplierName; });
      var remaining = groupItems.filter(function(i){ return !isTouched(entryFor(session,i)); }).length;
      var countEl = group.querySelector(".count");
      if(countEl) countEl.textContent = remaining === 0 ? "all reviewed" : remaining + " left";
    }
  }

  function submitList(){
    var items = itemsForStore(state.store, state.section);
    var session = loadSession(state.store, state.cycle, state.section);
    var storeName = STORES.filter(function(s){return s.id===state.store;})[0].name;
    var record = {
      date: todayLocal(),
      store: state.store,
      storeName: storeName,
      section: state.section,
      cycle: state.cycle,
      staffName: state.staffName,
      // null rather than undefined/"" when empty: Firestore rejects undefined.
      note: (session.note || "").trim() || null,
      itemCount: items.length,
      items: items.map(function(item){
        var e = entryFor(session, item);
        return {
          // Firestore rejects any field that's `undefined` (even nested),
          // and most catalog items simply omit nameEs rather than setting
          // it to null -- coerce it so the shared write doesn't fail.
          id:item.id, name:item.name, nameEs:item.nameEs || null, supplier:item.supplier,
          unit:item.unit, unitsPerBox:item.unitsPerBox, packType:item.packType || null,
          onHand:e.onHand, order:e.order, skipped:e.skipped
        };
      })
    };
    // This device's own copy is capped: the whole bonita_ol_* slice is
    // backed up as ONE Firestore doc (1 MiB max), and at ~14 KB an order a
    // phone sending most lists would outgrow it in a few months, silently
    // breaking that device's backup. The full history lives in the shared
    // collection regardless.
    var submissions = readJSON(SUBMISSIONS_KEY, []);
    submissions.push(record);
    writeJSON(SUBMISSIONS_KEY, submissions.slice(-LOCAL_SUBMISSIONS_KEPT));

    clearSession(state.store, state.cycle, state.section);
    state.confirmSubmitOpen = false;
    state.lastSubmission = record;
    state.historyWriteStatus = "pending";
    // Stay on a "Saving…" screen until the shared write actually settles
    // (success, failure, or gives up) instead of declaring success right
    // away -- a fire-and-forget write here previously meant "List saved"
    // could show even when the shared-history copy silently never landed
    // (e.g. the page got backgrounded/suspended on a phone right after
    // submitting, which iOS Safari does readily).
    go("submitting");
    pushSharedSubmission(record, function(){
      go("success");
    });
  }

  // Waits (bounded) for anonymous auth to be ready before attempting the
  // shared write. The broader cloudReady flag also waits on two Firestore
  // reads during boot and has its own 4s give-up timer there -- cloudUid
  // alone is the real precondition for this write, and submitting can
  // happen before that whole boot chain finishes.
  function waitForCloudAuth(timeoutMs, cb){
    if(cloudUid){ cb(true); return; }
    // Boot's own sign-in attempt may have failed or still be hanging (no
    // network at page load) -- nothing else ever retries it on its own, so
    // without actively calling signInAnonymously() again here, cloudUid
    // would simply never arrive even once connectivity comes back, making
    // "try again" a dead button. signInAnonymously() is safe to call again
    // even if a first attempt is still in flight or already succeeded.
    var settled = false;
    var timer = setTimeout(function(){
      if(settled) return;
      settled = true;
      cb(false);
    }, timeoutMs);
    firebase.auth().signInAnonymously().then(function(cred){
      if(settled) return;
      settled = true;
      clearTimeout(timer);
      cloudUid = cred.user.uid;
      cb(true);
    }).catch(function(){
      if(settled) return;
      settled = true;
      clearTimeout(timer);
      cb(false);
    });
  }

  // Mirrors a submission into a shared Firestore collection everyone can
  // read, separate from the per-device backup doc in writeJSON/pushToCloud.
  // Updates state.historyWriteStatus and always calls done() exactly once,
  // bounded in time either way, so the caller can wait for a real outcome
  // instead of assuming success.
  function pushSharedSubmission(record, done){
    done = done || function(){};
    if(!isFirebaseConfigured()){
      state.historyWriteStatus = "unavailable";
      done();
      return;
    }
    var settled = false;
    function finish(){
      if(settled) return;
      settled = true;
      done();
    }
    waitForCloudAuth(8000, function(authReady){
      if(settled) return;
      if(!authReady){
        state.historyWriteStatus = "unavailable";
        finish();
        return;
      }
      var writeTimer = setTimeout(function(){
        state.historyWriteStatus = "unavailable";
        finish();
      }, 6000);
      try{
        firebase.firestore().collection("shared_submissions").add(Object.assign({}, record, {
          submittedAt: firebase.firestore.FieldValue.serverTimestamp()
        })).then(function(){
          clearTimeout(writeTimer);
          state.historyWriteStatus = "ok";
          finish();
        }).catch(function(err){
          clearTimeout(writeTimer);
          state.historyWriteStatus = "error";
          state.historyWriteError = (err && (err.code || err.message)) || "unknown error";
          finish();
        });
      }catch(e){
        clearTimeout(writeTimer);
        state.historyWriteStatus = "error";
        state.historyWriteError = (e && e.message) || "unknown error";
        finish();
      }
    });
  }

  /* ============================= INIT ============================= */

  // The actual startup sequence, run once - either immediately (no Firebase
  // configured, or it's unreachable) or after a prior cloud save has been
  // restored into localStorage, so loadCatalog()/restoreAppState() always
  // see the right data regardless of which device this is.
  function boot(){
    var cfg = loadConfig();
    STORES = cfg.stores;
    STAFF = cfg.staff;
    catalog = loadCatalog();
    restoreAppState();
    render();
  }

  initCloudSync(boot);
})();
