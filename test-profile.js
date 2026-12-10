(function () {
  'use strict';
  if (new URLSearchParams(location.search).get('test-profile') !== '1') return;

  const prefix = 'am-tracker:test-profile:';
  function scopedStorage(name) {
    return {
      getItem: key => window[name].getItem(prefix + key),
      setItem: (key, value) => window[name].setItem(prefix + key, value),
      removeItem: key => window[name].removeItem(prefix + key)
    };
  }
  const storage = scopedStorage('localStorage');
  const NativeDate = Date;
  let clock = null;
  try {
    const saved = JSON.parse(storage.getItem('clock'));
    if (saved && Number.isFinite(saved.time) && Number.isFinite(saved.started)) clock = saved;
  } catch (_) {}

  function now() {
    return clock ? clock.time + NativeDate.now() - clock.started : NativeDate.now();
  }
  class TestDate extends NativeDate {
    constructor(...args) {
      super(...(args.length ? args : [now()]));
    }
    static now() { return now(); }
  }

  window.AMTestProfile = {
    storage,
    session: scopedStorage('sessionStorage'),
    Date: TestDate,
    hasClock: () => clock !== null,
    setClock(time) {
      clock = Number.isFinite(time) ? {time, started: NativeDate.now()} : null;
      try {
        if (clock) storage.setItem('clock', JSON.stringify(clock));
        else storage.removeItem('clock');
      } catch (_) {}
    }
  };
})();
