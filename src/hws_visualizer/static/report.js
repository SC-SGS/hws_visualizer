(function () {
  var PLOTS = __PLOTS_JSON__;
  var VIEWS = __VIEWS_JSON__;
  var SOURCES = __SOURCES_JSON__;
  var COMPARE_MODE = __COMPARE_MODE__;
  var CRAY = __CRAY_JSON__;
  // The Plotly template shared by all overview plots is emitted once (see
  // _hoist_template in report.py) and put back into every layout here.
  var TEMPLATE = __TEMPLATE_JSON__;
  if (TEMPLATE) {
    PLOTS.forEach(function(p) {
      if (p.layout && !p.layout.template) p.layout.template = TEMPLATE;
    });
  }
  var _sourceById = {};
  SOURCES.forEach(function(s) { _sourceById[s.id] = s; });
  var _activeViewIdx = 0;
  var _cardHome = {};
  var _expandSvg = __EXPAND_SVG_JSON__;
  var _customPlots = __CUSTOM_PLOTS_JSON__;
  // Cumulative energy counters (J): CPUs, NVIDIA and AMD GPUs write
  // power_total_energy_consumed, Intel GPUs power_total_energy_consumption.
  var _ENERGY_METRICS = ['power_total_energy_consumed', 'power_total_energy_consumption'];
  function _isEnergyPlot(p) {
    return p.group === 'power' && _ENERGY_METRICS.indexOf(p.metric) >= 0;
  }
  var _CUSTOM_COLORS = ['#6081ff','#f97316','#22c55e','#a855f7','#ef4444','#0ea5e9','#eab308','#ec4899'];
  var _seriesByUnit = {};
  // devkey -> {label, rank}. devkey is the composite (rank, device) filter key;
  // device ids are not unique across MPI ranks, so grouping/labels key on it.
  var _devkeyInfo = {};

  var _dlIcon = {
    width: 1000, height: 1000,
    path: 'M500,750 L500,350 M250,500 L500,300 L750,500 M100,50 L900,50',
    transform: 'matrix(1 0 0 -1 0 1000)',
  };

  function _showDlMenu(gd) {
    var prev = document.getElementById('_dl_menu');
    if (prev) { prev.remove(); if (prev._gd === gd) return; }
    var rect = gd.getBoundingClientRect();
    var menu = document.createElement('div');
    menu.id = '_dl_menu';
    menu._gd = gd;
    menu.className = 'dl-menu';
    menu.style.cssText = 'position:fixed;z-index:9999;top:' +
      (rect.top + 36) + 'px;right:' + (window.innerWidth - rect.right + 2) + 'px;';
    ['PNG', 'SVG'].forEach(function(fmt) {
      var btn = document.createElement('button');
      btn.className = 'dl-item';
      btn.textContent = fmt;
      btn.onclick = function(e) {
        e.stopPropagation();
        var title = ((gd.layout || {}).title || {}).text || 'plot';
        Plotly.downloadImage(gd, {
          format: fmt.toLowerCase(),
          filename: title.replace(/[—·]/g, '-').replace(/[^\w\-]/g, '_').replace(/_+/g, '_'),
        });
        menu.remove();
      };
      menu.appendChild(btn);
    });
    var pdfBtn = document.createElement('button');
    pdfBtn.className = 'dl-item';
    pdfBtn.textContent = 'PDF';
    pdfBtn.onclick = function(e) {
      e.stopPropagation();
      menu.remove();
      var w = gd.clientWidth || 800;
      var h = gd.clientHeight || 400;
      Plotly.toImage(gd, {format: 'svg', width: w, height: h}).then(function(svg) {
        var win = window.open('', '_blank');
        if (!win) { alert('Pop-up blocked — allow pop-ups for this page to export PDF.'); return; }
        win.document.write(
          '<html><head><style>' +
          '@page{size:' + w + 'px ' + h + 'px;margin:0}' +
          'body{margin:0}img{width:' + w + 'px;height:' + h + 'px;display:block}' +
          '</style></head><body>' +
          '<img src="' + svg + '" id="_pi"/>' +
          '<script>document.getElementById("_pi").addEventListener("load",function(){' +
          'window.addEventListener("afterprint",function(){window.close();});' +
          'window.focus();window.print();' +
          '});</scr' + 'ipt>' +
          '</body></html>'
        );
        win.document.close();
      });
    };
    menu.appendChild(pdfBtn);
    var isEnergyPlot = gd.classList && gd.classList.contains('energy-plot-div');
    if (!isEnergyPlot) {
      var sep = document.createElement('hr');
      menu.appendChild(sep);
      var dataBtn = document.createElement('button');
      dataBtn.className = 'dl-item';
      dataBtn.textContent = 'Data (JSON)';
      dataBtn.onclick = function(e) {
        e.stopPropagation();
        menu.remove();
        _exportPlotData(gd);
      };
      menu.appendChild(dataBtn);
    }
    document.body.appendChild(menu);
    setTimeout(function() {
      function handler(e) {
        if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener('click', handler); }
      }
      document.addEventListener('click', handler);
    }, 0);
  }

  function _exportPlotData(gd) {
    if (!gd._fullLayout) return;
    var xLayout = gd._fullLayout.xaxis;
    var yLayout = gd._fullLayout.yaxis;
    var isXZoomed = xLayout && xLayout.autorange === false;
    var isYZoomed = yLayout && yLayout.autorange === false;
    var xRange = (isXZoomed && xLayout) ? xLayout.range : null;
    var yRange = (isYZoomed && yLayout) ? yLayout.range : null;

    function filterXY(xArr, yArr) {
      if (!xRange && !yRange) return { x: xArr.slice(), y: yArr.slice() };
      var fx = [], fy = [];
      for (var i = 0; i < xArr.length; i++) {
        var xOk = !xRange || (xArr[i] >= xRange[0] && xArr[i] <= xRange[1]);
        var yOk = !yRange || (yArr[i] >= yRange[0] && yArr[i] <= yRange[1]);
        if (xOk && yOk) { fx.push(xArr[i]); fy.push(yArr[i]); }
      }
      return { x: fx, y: fy };
    }
    function filterEvents(evts) {
      if (!evts) return [];
      return evts.filter(function(ev) {
        return !xRange || (ev[0] >= xRange[0] && ev[0] <= xRange[1]);
      }).map(function(ev) { return { x: ev[0], label: ev[1] }; });
    }
    function getAxisLabel(titleField) {
      if (!titleField) return '';
      return typeof titleField === 'string' ? titleField : (titleField.text || '');
    }
    function sanitize(s) { return (s || '').replace(/[^\w-]/g, '_').replace(/_+/g, '_'); }

    var source;
    if (gd.id === 'modal-plot') {
      source = gd._exportSource;
    } else {
      var customCard = gd.closest && gd.closest('.custom-plot-card');
      source = customCard
        ? { type: 'custom', idx: parseInt(customCard.dataset.customIdx, 10) }
        : { type: 'regular', plotId: gd.id };
    }
    if (!source) return;

    var out = { format_version: '1.0' };
    var filename;

    if (source.type === 'regular') {
      var p = plotMap[source.plotId];
      if (!p) return;
      out.meta = { device: p.device, rank: p.rank, group: p.group, metric: p.metric };
      out.x_axis = { label: getAxisLabel(p.layout && p.layout.xaxis && p.layout.xaxis.title) };
      out.y_axis = { label: getAxisLabel(p.layout && p.layout.yaxis && p.layout.yaxis.title) };
      if (COMPARE_MODE && p.sources) {
        // Each visible source becomes one series of the overlay.
        out.type = 'overlay';
        out.title = p.label;
        var checkedSrc = getChecked('source');
        var evSel = getChecked('eventsrc');
        out.series = [];
        p.sources.forEach(function(sid, i) {
          if (!checkedSrc.has(sid)) return;
          var tr = p.data[i];
          var sLabel = _sourceLabel(sid);
          out.series.push({
            label: sLabel,
            meta: { source: sLabel, device: p.device, rank: p.rank, group: p.group, metric: p.metric },
            data: filterXY(tr.x, tr.y),
            events: evSel.has(sid) ? filterEvents((p.eventsBySource || {})[sid] || []) : [],
          });
        });
      } else {
        var trace = p.data[0];
        out.type = 'single';
        out.title = p.label;
        out.data = filterXY(trace.x, trace.y);
        out.events = filterEvents(p.events);
      }
      filename = sanitize(p.device + '_' + p.metric) + '.json';
    } else if (source.type === 'custom') {
      var cp = _customPlots[source.idx];
      if (!cp || cp.series.length === 0) return;
      var fp = plotMap[cp.series[0].plotId];
      out.type = 'overlay';
      out.title = cp.title || ('Custom Plot ' + (source.idx + 1));
      out.x_axis = { label: getAxisLabel(fp && fp.layout && fp.layout.xaxis && fp.layout.xaxis.title) };
      out.y_axis = { label: cp.unit || '' };
      out.series = cp.series.map(function(s) {
        var sp = plotMap[s.plotId];
        if (!sp) return null;
        var t = _traceForSeries(sp, s);
        var hasEvents = cp.eventSeries && cp.eventSeries.indexOf(_seriesKey(s)) >= 0;
        var meta = { device: sp.device, rank: sp.rank, group: sp.group, metric: sp.metric };
        if (COMPARE_MODE) meta.source = _sourceLabel(s.sourceId);
        return {
          label: s.label,
          meta: meta,
          data: filterXY(t.x, t.y),
          events: hasEvents ? filterEvents(_eventsForSeries(sp, s)) : [],
        };
      }).filter(function(x) { return x; });
      filename = sanitize(cp.title || 'custom_plot') + '.json';
    } else {
      return;
    }

    out.view = {
      x_range: xRange ? [xRange[0], xRange[1]] : null,
      y_range: yRange ? [yRange[0], yRange[1]] : null,
      zoomed: !!(xRange || yRange),
    };

    var blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  var _dlBtn = {
    name: 'Download (PNG / SVG / PDF / Data)',
    icon: _dlIcon,
    click: _showDlMenu,
  };

  var _dlBtnNoData = {
    name: 'Download (PNG / SVG / PDF)',
    icon: _dlIcon,
    click: _showDlMenu,
  };

  document.querySelectorAll('.plot-card').forEach(function(card) {
    var btn = card.querySelector('[data-plot-id]');
    if (btn) _cardHome[btn.dataset.plotId] = { parent: card.parentNode, next: card.nextSibling };
  });

  function _metricMatches(card, inclMetrics) {
    if (inclMetrics === 'all') return true;
    var g = card.dataset.group;
    var m = card.dataset.metric;
    for (var i = 0; i < inclMetrics.length; i++) {
      var spec = inclMetrics[i];
      if (spec === g) return true;
      if (spec === g + '.' + m) return true;
    }
    return false;
  }

  function _restoreToDevice() {
    // Reverse DOM order so that when we insert card X before h.next(X),
    // h.next(X) has already been restored to its original parent.
    // Forward order fails when multiple cards from the same grid are in a
    // view-group-section: inserting A before B throws if B is still in the
    // view-group-section rather than in A's original parent.
    var toRestore = Array.from(document.querySelectorAll('.view-group-section .plot-card'));
    toRestore.reverse().forEach(function(card) {
      var btn = card.querySelector('[data-plot-id]');
      var pid = btn && btn.dataset.plotId;
      if (pid && _cardHome[pid]) {
        var h = _cardHome[pid];
        h.parent.insertBefore(card, h.next);
      }
      var badge = card.querySelector('.view-device-badge');
      if (badge) badge.remove();
    });
    document.querySelectorAll('.view-group-section').forEach(function(s) { s.remove(); });
    document.querySelectorAll('.sampler-section').forEach(function(s) { s.style.display = ''; });
  }

  function _getCardKey(card, level) {
    if (level === 'rank')   return card.dataset.rank;
    // Group on the composite devkey so same-named devices on different ranks are
    // never merged into one section.
    if (level === 'device') return card.dataset.devkey;
    if (level === 'group')  return card.dataset.group;
    return 'unknown';
  }

  function _getLevelTitle(level, key, rankGrouped) {
    if (level === 'rank') return key === 'none' ? 'All Devices' : 'Rank ' + key;
    if (level === 'device') {
      var info = _devkeyInfo[key];
      if (!info) return key;
      var t = info.label;
      if (!rankGrouped && info.rank && info.rank !== 'none') t += '  (rank ' + info.rank + ')';
      return t;
    }
    return key;
  }

  function _sortLevelKeys(keys, level) {
    if (level === 'rank') {
      return keys.sort(function(a, b) {
        if (a === 'none' && b === 'none') return 0;
        if (a === 'none') return -1;
        if (b === 'none') return 1;
        return parseInt(a) - parseInt(b);
      });
    }
    if (level === 'device') {
      // Sort by display label, then rank, so devices read alphabetically.
      return keys.sort(function(a, b) {
        var ia = _devkeyInfo[a] || {}, ib = _devkeyInfo[b] || {};
        var la = ia.label || a, lb = ib.label || b;
        if (la !== lb) return la < lb ? -1 : 1;
        return (parseInt(ia.rank) || 0) - (parseInt(ib.rank) || 0);
      });
    }
    return keys.sort();
  }

  // Recursively build nested .view-group-section DOM from a pre-filtered card list.
  // levels: array of level names e.g. ['rank', 'device', 'group']
  // container/refNode: insertion point (refNode may be null → appendChild)
  function _buildNestedSections(cards, levels, container, refNode, rankGrouped) {
    var level = levels[0];
    var restLevels = levels.slice(1);
    var isLeaf = restLevels.length === 0;

    var keyOrder = [];
    var byKey = {};
    cards.forEach(function(card) {
      var k = _getCardKey(card, level);
      if (!byKey[k]) { byKey[k] = []; keyOrder.push(k); }
      byKey[k].push(card);
    });
    _sortLevelKeys(keyOrder, level);

    keyOrder.forEach(function(k) {
      var sec = document.createElement('details');
      sec.className = 'view-group-section';
      sec.open = true;
      var titleEl = document.createElement('summary');
      titleEl.className = 'view-group-title';
      titleEl.textContent = _getLevelTitle(level, k, rankGrouped);
      sec.appendChild(titleEl);

      if (isLeaf) {
        var showBadge = level !== 'device';
        var grid = document.createElement('div');
        grid.className = 'plots-grid';
        byKey[k].forEach(function(card) {
          if (showBadge && !card.querySelector('.view-device-badge')) {
            var badge = document.createElement('div');
            badge.className = 'view-device-badge';
            var bl = card.dataset.deviceLabel || card.dataset.device;
            // Device ids are not unique across MPI ranks; disambiguate the badge
            // with the rank unless the view is already grouped by rank.
            if (!rankGrouped && card.dataset.rank && card.dataset.rank !== 'none') {
              bl += '  (rank ' + card.dataset.rank + ')';
            }
            badge.textContent = bl;
            card.insertBefore(badge, card.firstChild);
          }
          grid.appendChild(card);
        });
        sec.appendChild(grid);
      } else {
        _buildNestedSections(byKey[k], restLevels, sec, null, rankGrouped);
      }

      if (refNode) {
        container.insertBefore(sec, refNode);
      } else {
        container.appendChild(sec);
      }
    });
  }

  // ── Custom Plot Builder ──────────────────────────────────────────────

  // A custom-plot series identifies one curve: a plot card + a source file.
  function _seriesKey(s) { return s.plotId + '@' + (s.sourceId || 's0'); }

  // The Plotly trace for a given series (the source-indexed trace in compare
  // mode, or the single trace in single-file mode).
  function _traceForSeries(p, s) {
    var i = 0;
    if (p.sources && s && s.sourceId) {
      var k = p.sources.indexOf(s.sourceId);
      if (k >= 0) i = k;
    }
    return p.data[i] || p.data[0];
  }

  // Events for a given series' source. Single-file plots carry a flat `events`
  // array; compare plots carry `eventsBySource`.
  function _eventsForSeries(p, s) {
    if (p.eventsBySource) return p.eventsBySource[(s && s.sourceId) || 's0'] || [];
    return p.events || [];
  }

  // Build unit catalog from PLOTS metadata (populated once after PLOTS is available)
  function _initSeriesCatalog() {
    PLOTS.forEach(function(p) {
      var u = p.unit !== undefined ? p.unit : '';
      if (!_seriesByUnit[u]) _seriesByUnit[u] = [];
      _seriesByUnit[u].push(p);
      if (p.devkey && !_devkeyInfo[p.devkey]) {
        _devkeyInfo[p.devkey] = { label: p.device, rank: p.rank };
      }
    });
  }

  function _buildEventAnnotations(idx) {
    var cp = _customPlots[idx];
    if (!cp.eventSeries || cp.eventSeries.length === 0) return { shapes: [], annotations: [] };
    // Map seriesKey → series object
    var byKey = {};
    cp.series.forEach(function(s) { byKey[_seriesKey(s)] = s; });
    // Collect events as [t, name, color]
    var allEvents = [];
    cp.eventSeries.forEach(function(key) {
      var s = byKey[key];
      if (!s) return;
      var p = plotMap[s.plotId];
      if (!p) return;
      var color = s.color || '#6081ff';
      _eventsForSeries(p, s).forEach(function(ev) { allEvents.push([ev[0], ev[1], color]); });
    });
    if (allEvents.length === 0) return { shapes: [], annotations: [] };
    var tMin = Infinity, tMax = -Infinity;
    cp.series.forEach(function(s) {
      var src = plotMap[s.plotId];
      var tr = src ? _traceForSeries(src, s) : null;
      if (tr && tr.x && tr.x.length) {
        tMin = Math.min(tMin, tr.x[0]);
        tMax = Math.max(tMax, tr.x[tr.x.length - 1]);
      }
    });
    if (!isFinite(tMin)) { tMin = 0; tMax = 1; }
    // Inline stagger — same algorithm as Python _stagger_events, carrying color through
    var LEVELS = [0.97, 0.82, 0.67, 0.52];
    var threshold = ((tMax - tMin) || 1.0) * 0.06;
    var lastT = {};
    var shapes = [], annotations = [];
    allEvents.slice().sort(function(a, b) { return a[0] - b[0]; }).forEach(function(ev) {
      var t = ev[0], name = ev[1], color = ev[2], chosen = 0;
      for (var li = 0; li < LEVELS.length; li++) {
        if (t - (lastT[li] !== undefined ? lastT[li] : -1e18) >= threshold) { chosen = li; break; }
      }
      lastT[chosen] = t;
      var yPaper = LEVELS[chosen];
      shapes.push({ type: 'line', x0: t, x1: t, xref: 'x', yref: 'paper',
        y0: 0, y1: 1, line: { dash: 'dot', color: color, width: 1.5 } });
      annotations.push({ x: t, y: yPaper, xref: 'x', yref: 'paper',
        text: String(name), showarrow: false,
        font: { size: 10, color: color },
        xanchor: 'left', yanchor: 'top', textangle: -90,
        bgcolor: 'rgba(255,255,255,0.72)', borderpad: 2 });
    });
    return { shapes: shapes, annotations: annotations };
  }

  function _buildCustomTraces(idx) {
    return _customPlots[idx].series.map(function(s) {
      var src = plotMap[s.plotId];
      var t = Object.assign({}, _traceForSeries(src, s));
      t.line       = Object.assign({}, t.line,   { color: s.color });
      t.marker     = Object.assign({}, t.marker, { color: s.color });
      t.hoverlabel = { bgcolor: s.color, bordercolor: s.color, font: { color: '#ffffff' } };
      t.name       = s.label;
      t.showlegend = true;
      return t;
    });
  }

  function _buildCustomLayout(idx) {
    var cp = _customPlots[idx];
    var ev = _buildEventAnnotations(idx);
    // Derive time unit from first series' x-axis layout (falls back to "s")
    var xLabel = 'Time [s]';
    if (cp.series.length > 0) {
      var fp = plotMap[cp.series[0].plotId];
      var xt = fp && fp.layout && fp.layout.xaxis && fp.layout.xaxis.title;
      if (xt) xLabel = typeof xt === 'string' ? xt : (xt.text || xLabel);
    }
    return {
      title: { text: cp.title || '', font: { size: 12 } },
      height: 315,
      margin: { l: 65, r: 20, t: 50, b: 80 },
      hovermode: 'closest',
      showlegend: true,
      legend: { orientation: 'h', y: -0.42, x: 0, xanchor: 'left', font: { size: 11 } },
      yaxis: { title: { text: cp.unit || '' } },
      xaxis: { title: { text: xLabel } },
      shapes: ev.shapes,
      annotations: ev.annotations,
    };
  }

  function _renderChips(idx, el) {
    el.innerHTML = '';
    _customPlots[idx].series.forEach(function(s, si) {
      var chip = document.createElement('span');
      chip.className = 'series-chip';
      var dot = document.createElement('span');
      dot.className = 'series-chip-dot';
      dot.style.background = s.color;
      chip.appendChild(dot);
      var lbl = document.createElement('span');
      lbl.className = 'series-chip-label';
      lbl.textContent = s.label;
      chip.appendChild(lbl);
      var rm = document.createElement('button');
      rm.className = 'series-chip-remove';
      rm.textContent = '×';
      rm.title = 'Remove series';
      rm.dataset.si = si;
      rm.dataset.idx = idx;
      rm.onclick = function() { _removeSeries(idx, si); };
      chip.appendChild(rm);
      el.appendChild(chip);
    });
  }

  function _refreshCustomCard(idx) {
    var cp = _customPlots[idx];
    var card = document.querySelector('.custom-plot-card[data-custom-idx="' + idx + '"]');
    if (!card) return;
    var badge = card.querySelector('.custom-plot-unit-badge');
    if (badge) {
      badge.style.display = cp.unit ? '' : 'none';
      badge.textContent = cp.unit ? 'Y: ' + cp.unit : '';
    }
    var chipsEl = card.querySelector('.series-chips');
    if (chipsEl) _renderChips(idx, chipsEl);
    var picker = card.querySelector('.series-picker');
    if (picker) picker.remove();

    // Update events selector
    var evSection = card.querySelector('.custom-events-section');
    if (evSection) {
      var evItems = evSection.querySelector('.custom-events-items');
      evItems.innerHTML = '';
      var hasAnyEvents = false;
      cp.series.forEach(function(s) {
        var p = plotMap[s.plotId];
        if (!p || _eventsForSeries(p, s).length === 0) return;
        hasAnyEvents = true;
        var lbl = document.createElement('label');
        lbl.className = 'custom-events-item';
        var cb = document.createElement('input');
        cb.type = 'checkbox';
        var skey = _seriesKey(s);
        cb.checked = cp.eventSeries.indexOf(skey) >= 0;
        (function(key, i, checkbox) {
          checkbox.onchange = function() {
            var pos = _customPlots[i].eventSeries.indexOf(key);
            if (checkbox.checked && pos < 0) _customPlots[i].eventSeries.push(key);
            if (!checkbox.checked && pos >= 0) _customPlots[i].eventSeries.splice(pos, 1);
            var pEl = document.querySelector('.custom-plot-card[data-custom-idx="' + i + '"] .custom-plot-div');
            if (pEl && pEl._fullLayout) _renderCustomPlotly(i, pEl);
          };
        })(skey, idx, cb);
        lbl.appendChild(cb);
        var nameEl = document.createElement('span');
        nameEl.textContent = s.label;
        lbl.appendChild(nameEl);
        evItems.appendChild(lbl);
      });
      evSection.style.display = hasAnyEvents ? '' : 'none';
    }

    var plotEl = card.querySelector('.custom-plot-div');
    var emptyEl = card.querySelector('.custom-plot-empty');
    if (cp.series.length > 0) {
      if (emptyEl) emptyEl.style.display = 'none';
      if (plotEl) { plotEl.style.display = ''; _renderCustomPlotly(idx, plotEl); }
    } else {
      if (plotEl) { plotEl.style.display = 'none'; if (plotEl._fullLayout) Plotly.purge(plotEl); }
      if (emptyEl) emptyEl.style.display = '';
    }
  }

  function _renderCustomPlotly(idx, el) {
    var traces = _buildCustomTraces(idx);
    var layout = _buildCustomLayout(idx);
    // Grow height + bottom margin together per extra legend row so the plot area
    // stays the same size. ~2 items fit per row for typical label lengths.
    var n = _customPlots[idx].series.length;
    var extraRows = Math.max(0, Math.ceil(n / 2) - 1);
    layout.height = 315 + extraRows * 24;
    layout.margin = { l: 65, r: 20, t: 50, b: 80 + extraRows * 24 };
    Plotly.react(el, traces, layout, {
      responsive: true, displayModeBar: true,
      modeBarButtonsToRemove: ['select2d', 'lasso2d', 'autoScale2d', 'toImage'],
      modeBarButtonsToAdd: [_dlBtn], displaylogo: false,
    });
  }

  function _openSeriesPicker(idx, card) {
    var existing = card.querySelector('.series-picker');
    if (existing) { existing.remove(); return; }
    var cp = _customPlots[idx];
    var lockedUnit = cp.unit;
    var selectedPlotId = null;
    var selectedSourceId = null;

    // Build map of "group.metric|||unit" -> {display, unit, metrickey, entries[]}
    var metricMap = {};
    PLOTS.forEach(function(p) {
      var key = p.group + '.' + p.metric + '|||' + (p.unit || '');
      if (!metricMap[key]) {
        metricMap[key] = {
          display: p.group + ' · ' + p.metric + (p.unit ? '  [' + p.unit + ']' : ''),
          unit: p.unit || '',
          metrickey: p.metrickey,
          entries: [],
        };
      }
      metricMap[key].entries.push(p);
    });

    var picker = document.createElement('div');
    picker.className = 'series-picker';

    var metricLabel = document.createElement('div');
    metricLabel.className = 'series-picker-label';
    metricLabel.textContent = 'Metric';
    picker.appendChild(metricLabel);
    var metricSel = document.createElement('select');

    // Sort: locked-unit options first, then others alphabetically
    var sortedKeys = Object.keys(metricMap).sort(function(a, b) {
      var ua = metricMap[a].unit, ub = metricMap[b].unit;
      if (lockedUnit) {
        if (ua === lockedUnit && ub !== lockedUnit) return -1;
        if (ub === lockedUnit && ua !== lockedUnit) return 1;
      }
      return metricMap[a].display < metricMap[b].display ? -1 : 1;
    });

    // (Re)build the metric dropdown, listing only metrics whose Metric Group
    // filter checkbox is currently checked. Preserves the current selection.
    function buildMetricOptions() {
      var fMetrics = getChecked('metric');
      var prev = metricSel.value;
      metricSel.innerHTML = '';
      var defOpt = document.createElement('option');
      defOpt.value = ''; defOpt.textContent = '— select metric —';
      defOpt.disabled = true;
      metricSel.appendChild(defOpt);

      var unitsSeen = [];
      var optsByUnit = {};
      var prevStillThere = false;
      sortedKeys.forEach(function(key) {
        if (!fMetrics.has(metricMap[key].metrickey)) return;
        if (key === prev) prevStillThere = true;
        var u = metricMap[key].unit;
        if (!optsByUnit[u]) { optsByUnit[u] = []; unitsSeen.push(u); }
        var opt = document.createElement('option');
        opt.value = key;
        opt.textContent = metricMap[key].display;
        if (lockedUnit && u !== lockedUnit) opt.disabled = true;
        optsByUnit[u].push(opt);
      });
      unitsSeen.forEach(function(u) {
        var grp = document.createElement('optgroup');
        grp.label = u ? '[' + u + ']' : '[no unit]';
        optsByUnit[u].forEach(function(opt) { grp.appendChild(opt); });
        metricSel.appendChild(grp);
      });
      metricSel.value = prevStillThere ? prev : '';
      if (!metricSel.value) defOpt.selected = true;
    }
    buildMetricOptions();
    metricSel._refreshOptions = buildMetricOptions;
    picker.appendChild(metricSel);

    var sourceLabel = document.createElement('div');
    sourceLabel.className = 'series-picker-label';
    sourceLabel.textContent = 'Source';
    picker.appendChild(sourceLabel);

    // Custom hoverable device list (replaces <select> for hover preview support)
    var deviceList = document.createElement('div');
    deviceList.className = 'series-device-list';
    picker.appendChild(deviceList);

    // Live preview chart area
    var previewArea = document.createElement('div');
    previewArea.className = 'series-preview-area';
    var previewLbl = document.createElement('div');
    previewLbl.className = 'series-preview-label';
    previewLbl.textContent = 'Preview';
    previewArea.appendChild(previewLbl);
    var previewPlotEl = document.createElement('div');
    previewPlotEl.className = 'series-preview-plot';
    previewArea.appendChild(previewPlotEl);
    picker.appendChild(previewArea);

    var actions = document.createElement('div');
    actions.className = 'series-picker-actions';
    var addBtn = document.createElement('button');
    addBtn.className = 'picker-add-btn';
    addBtn.textContent = 'Add';
    addBtn.disabled = true;
    var cancelBtn = document.createElement('button');
    cancelBtn.className = 'picker-cancel-btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.onclick = function() {
      if (previewPlotEl._fullLayout) Plotly.purge(previewPlotEl);
      picker.remove();
    };
    actions.appendChild(addBtn);
    actions.appendChild(cancelBtn);
    picker.appendChild(actions);

    function _showPreview(plotId, sourceId) {
      var src = plotMap[plotId];
      if (!src) return;
      previewArea.style.display = 'flex';
      var previewColor = _nextUnusedColor(cp);
      var pt = Object.assign({}, _traceForSeries(src, { plotId: plotId, sourceId: sourceId }));
      pt.line       = Object.assign({}, pt.line,   { color: previewColor, width: 2 });
      pt.marker     = Object.assign({}, pt.marker, { color: previewColor, size: 3 });
      pt.showlegend = false;
      pt.hoverinfo  = 'none';
      var previewLayout = {
        height: 140,
        margin: { l: 42, r: 8, t: 6, b: 32 },
        showlegend: false,
        hovermode: false,
        xaxis: { tickfont: { size: 9 } },
        yaxis: { tickfont: { size: 9 }, title: { text: cp.unit || src.unit || '', font: { size: 9 } } },
        paper_bgcolor: '#f1f5f9',
        plot_bgcolor: '#f1f5f9',
      };
      Plotly.react(previewPlotEl, [pt], previewLayout, { responsive: false, displayModeBar: false });
    }

    function _populateDeviceList(key) {
      deviceList.innerHTML = '';
      selectedPlotId = null;
      selectedSourceId = null;
      addBtn.disabled = true;
      previewArea.style.display = 'none';
      if (previewPlotEl._fullLayout) Plotly.purge(previewPlotEl);
      if (!key || !metricMap[key]) return;
      var fDevices = getChecked('device');
      var fMetrics = getChecked('metric');
      var fSources = COMPARE_MODE ? getChecked('source') : null;
      metricMap[key].entries.forEach(function(p) {
        if (!fDevices.has(p.devkey) || !fMetrics.has(p.metrickey)) return;
        var srcList = (COMPARE_MODE && p.sources) ? p.sources : ['s0'];
        srcList.forEach(function(sid) {
          if (fSources && !fSources.has(sid)) return;
          var item = document.createElement('div');
          item.className = 'series-device-option';
          var rankStr = p.rank !== 'none' ? '  (rank ' + p.rank + ')' : '';
          var srcStr = COMPARE_MODE ? '  —  ' + _sourceLabel(sid) : '';
          item.textContent = p.device + rankStr + srcStr;
          item.addEventListener('mouseenter', function() { _showPreview(p.id, sid); });
          item.addEventListener('click', function() {
            deviceList.querySelectorAll('.series-device-option').forEach(function(o) {
              o.classList.remove('selected');
            });
            item.classList.add('selected');
            selectedPlotId = p.id;
            selectedSourceId = sid;
            addBtn.disabled = false;
            _showPreview(p.id, sid);
          });
          deviceList.appendChild(item);
        });
      });
      if (deviceList.children.length === 0) {
        var msg = document.createElement('div');
        msg.style.cssText = 'padding:0.35rem 0.6rem;font-size:0.78rem;color:#94a3b8;font-style:italic;';
        msg.textContent = 'No sources match current filters';
        deviceList.appendChild(msg);
      }
    }

    metricSel.addEventListener('change', function() {
      _populateDeviceList(metricSel.value);
    });

    addBtn.onclick = function() {
      if (selectedPlotId) {
        if (previewPlotEl._fullLayout) Plotly.purge(previewPlotEl);
        _addSeries(idx, selectedPlotId, selectedSourceId);
      }
    };

    var plotEl = card.querySelector('.custom-plot-div');
    card.insertBefore(picker, plotEl || null);
  }

  function _resolveSeriesId(group, metric, device, rank) {
    for (var i = 0; i < PLOTS.length; i++) {
      var p = PLOTS[i];
      if (p.group === group && p.metric === metric &&
          p.device === device && p.rank === String(rank)) return p.id;
    }
    return null;
  }

  function _updateExportBtnState() {
    var btn = document.querySelector('.custom-export-btn');
    if (btn) btn.disabled = _customPlots.length === 0;
  }

  function _nextUnusedColor(cp) {
    var used = cp.series.map(function(s) { return s.color; });
    for (var i = 0; i < _CUSTOM_COLORS.length; i++) {
      if (used.indexOf(_CUSTOM_COLORS[i]) < 0) return _CUSTOM_COLORS[i];
    }
    return _CUSTOM_COLORS[cp.series.length % _CUSTOM_COLORS.length];
  }

  function _sourceLabel(sourceId) {
    var s = _sourceById[sourceId];
    return s ? s.label : sourceId;
  }

  function _seriesLabel(p, sourceId) {
    var rankStr = p.rank !== 'none' ? ' (rank ' + p.rank + ')' : '';
    var srcPrefix = COMPARE_MODE ? (_sourceLabel(sourceId) + ' · ') : '';
    return srcPrefix + p.device + rankStr + ' · ' + p.metric;
  }

  function _addSeries(idx, plotId, sourceId) {
    var cp = _customPlots[idx];
    var p  = plotMap[plotId];
    if (!p) return;
    if (!cp.unit) cp.unit = p.unit || '';
    var color = _nextUnusedColor(cp);
    sourceId = sourceId || (p.sources ? p.sources[0] : 's0');
    cp.series.push({ plotId: plotId, sourceId: sourceId, color: color,
                     label: _seriesLabel(p, sourceId) });
    _refreshCustomCard(idx);
  }

  function _removeSeries(idx, si) {
    var removedKey = _seriesKey(_customPlots[idx].series[si]);
    _customPlots[idx].series.splice(si, 1);
    if (_customPlots[idx].series.length === 0) _customPlots[idx].unit = null;
    var ePos = _customPlots[idx].eventSeries.indexOf(removedKey);
    if (ePos >= 0) _customPlots[idx].eventSeries.splice(ePos, 1);
    _refreshCustomCard(idx);
  }

  function _renderCustomCard(idx, grid) {
    var card = document.createElement('div');
    card.className = 'custom-plot-card';
    card.dataset.customIdx = String(idx);

    // Header
    var header = document.createElement('div');
    header.className = 'custom-plot-header';
    var titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'custom-plot-title-input';
    titleInput.placeholder = 'Custom Plot ' + (idx + 1);
    titleInput.value = _customPlots[idx].title || '';
    titleInput.oninput = (function(i, inp) {
      return function() {
        _customPlots[i].title = inp.value;
        var pEl = document.querySelector('.custom-plot-card[data-custom-idx="' + i + '"] .custom-plot-div');
        if (pEl && pEl._fullLayout) _renderCustomPlotly(i, pEl);
      };
    })(idx, titleInput);
    header.appendChild(titleInput);
    var unitBadge = document.createElement('span');
    unitBadge.className = 'custom-plot-unit-badge';
    unitBadge.style.display = 'none';
    header.appendChild(unitBadge);
    var expandBtn = document.createElement('button');
    expandBtn.className = 'expand-btn';
    expandBtn.title = 'Expand plot';
    expandBtn.innerHTML = _expandSvg;
    expandBtn.onclick = (function(i) {
      return function(e) {
        e.stopPropagation();
        if (_customPlots[i].series.length === 0) return;
        openModal({ label: _customPlots[i].title || ('Custom Plot ' + (i + 1)),
                    data: _buildCustomTraces(i), layout: _buildCustomLayout(i),
                    _customIdx: i });
      };
    })(idx);
    header.appendChild(expandBtn);
    var delBtn = document.createElement('button');
    delBtn.className = 'custom-delete-btn';
    delBtn.title = 'Delete this plot';
    delBtn.textContent = '✕';
    delBtn.onclick = (function(i) { return function() { _deleteCustomPlot(i); }; })(idx);
    header.appendChild(delBtn);
    card.appendChild(header);

    // Chips
    var chipsEl = document.createElement('div');
    chipsEl.className = 'series-chips';
    card.appendChild(chipsEl);

    // Add series button
    var addBtn = document.createElement('button');
    addBtn.className = 'add-series-btn';
    addBtn.textContent = '+ Add Series';
    addBtn.onclick = (function(i) { return function() { _openSeriesPicker(i, card); }; })(idx);
    card.appendChild(addBtn);

    // Events selector (shown only when series with events exist)
    var evSection = document.createElement('div');
    evSection.className = 'custom-events-section';
    evSection.style.display = 'none';
    var evHeader = document.createElement('div');
    evHeader.className = 'custom-events-header';
    evHeader.textContent = 'Events from:';
    evSection.appendChild(evHeader);
    var evItems = document.createElement('div');
    evItems.className = 'custom-events-items';
    evSection.appendChild(evItems);
    card.appendChild(evSection);

    // Empty state
    var emptyEl = document.createElement('p');
    emptyEl.className = 'custom-plot-empty';
    emptyEl.textContent = 'Add a series to start';
    card.appendChild(emptyEl);

    // Plot div (hidden until a series is added)
    var plotEl = document.createElement('div');
    plotEl.className = 'custom-plot-div';
    plotEl.style.display = 'none';
    card.appendChild(plotEl);

    grid.appendChild(card);
  }

  function _deleteCustomPlot(idx) {
    // Purge the Plotly instance before removing the element
    var card = document.querySelector('.custom-plot-card[data-custom-idx="' + idx + '"]');
    if (card) {
      var plotEl = card.querySelector('.custom-plot-div');
      if (plotEl && plotEl._fullLayout) Plotly.purge(plotEl);
    }
    _customPlots.splice(idx, 1);
    var grid = document.querySelector('.custom-view-container .plots-grid');
    if (!grid) return;
    grid.innerHTML = '';
    _customPlots.forEach(function(_, i) {
      _renderCustomCard(i, grid);
      _refreshCustomCard(i);
    });
    _updateExportBtnState();
    applyFilters();
  }

  function _newCustomPlot(grid) {
    var idx = _customPlots.length;
    _customPlots.push({ unit: null, series: [], title: '', eventSeries: [] });
    _renderCustomCard(idx, grid);
    _updateExportBtnState();
  }

  function _exportCustomPlots() {
    var out = _customPlots.map(function(cp) {
      var byKey = {};
      cp.series.forEach(function(s) { byKey[_seriesKey(s)] = s; });
      return {
        title: cp.title || '',
        series: cp.series.map(function(s) {
          var p = plotMap[s.plotId];
          if (!p) return null;
          return { group: p.group, metric: p.metric, device: p.device, rank: p.rank,
                   source: s.sourceId || 's0', color: s.color };
        }).filter(function(x) { return x; }),
        event_series: (cp.eventSeries || []).map(function(key) {
          var s = byKey[key];
          if (!s) return null;
          var p = plotMap[s.plotId];
          if (!p) return null;
          return { group: p.group, metric: p.metric, device: p.device, rank: p.rank,
                   source: s.sourceId || 's0' };
        }).filter(function(x) { return x; }),
      };
    });
    var blob = new Blob([JSON.stringify({ custom_plots: out }, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'custom_plots.json';
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function _importCustomPlots(file, grid) {
    var reader = new FileReader();
    reader.onload = function(e) {
      try {
        var data = JSON.parse(e.target.result);
        (data.custom_plots || []).forEach(function(cp) {
          var entry = { unit: null, title: cp.title || '', series: [], eventSeries: [] };
          (cp.series || []).forEach(function(s) {
            var plotId = _resolveSeriesId(s.group, s.metric, s.device, s.rank);
            if (!plotId) return;
            if (!entry.unit) entry.unit = plotMap[plotId].unit || '';
            var sourceId = s.source || 's0';
            entry.series.push({ plotId: plotId, sourceId: sourceId, color: s.color,
                                label: _seriesLabel(plotMap[plotId], sourceId) });
          });
          if (entry.series.length === 0) return;
          (cp.event_series || []).forEach(function(s) {
            var plotId = _resolveSeriesId(s.group, s.metric, s.device, s.rank);
            if (plotId) entry.eventSeries.push(plotId + '@' + (s.source || 's0'));
          });
          _customPlots.push(entry);
        });
        grid.innerHTML = '';
        _customPlots.forEach(function(_, i) { _renderCustomCard(i, grid); _refreshCustomCard(i); });
        _updateExportBtnState();
      } catch(err) {
        alert('Failed to import custom plots: ' + err.message);
      }
    };
    reader.readAsText(file);
  }

  function _buildCustomView() {
    document.querySelectorAll('.sampler-section').forEach(function(s) { s.style.display = 'none'; });
    var container = document.createElement('div');
    container.className = 'custom-view-container';
    var toolbar = document.createElement('div');
    toolbar.className = 'custom-view-toolbar';
    var newBtn = document.createElement('button');
    newBtn.className = 'new-plot-btn';
    newBtn.textContent = '+ New Plot';
    toolbar.appendChild(newBtn);
    var exportBtn = document.createElement('button');
    exportBtn.className = 'toolbar-secondary-btn custom-export-btn';
    exportBtn.textContent = 'Export';
    exportBtn.disabled = _customPlots.length === 0;
    exportBtn.onclick = _exportCustomPlots;
    toolbar.appendChild(exportBtn);
    var importInput = document.createElement('input');
    importInput.type = 'file'; importInput.accept = '.json';
    importInput.style.display = 'none';
    var importLabel = document.createElement('label');
    importLabel.className = 'toolbar-secondary-btn';
    importLabel.textContent = 'Import';
    importLabel.appendChild(importInput);
    toolbar.appendChild(importLabel);
    container.appendChild(toolbar);
    var grid = document.createElement('div');
    grid.className = 'plots-grid';
    container.appendChild(grid);
    newBtn.onclick = function() { _newCustomPlot(grid); };
    importInput.onchange = function() {
      if (importInput.files[0]) { _importCustomPlots(importInput.files[0], grid); importInput.value = ''; }
    };
    _customPlots.forEach(function(_, i) { _renderCustomCard(i, grid); });
    var mainEl = document.querySelector('.main');
    var tabBar = document.getElementById('view-tabs');
    var refNode = tabBar ? tabBar.nextSibling : document.querySelector('.report-header').nextSibling;
    mainEl.insertBefore(container, refNode);
    // Cards are now in the document — restore series chips and charts from state.
    _customPlots.forEach(function(_, i) { _refreshCustomCard(i); });
  }

  // ── Energy Dashboard ─────────────────────────────────────────────────────

  function _fmtEnergy(joules) {
    if (Math.abs(joules) >= 1e6) return { val: (joules / 1e6).toFixed(2), unit: 'MJ' };
    if (Math.abs(joules) >= 1000) return { val: (joules / 1000).toFixed(2), unit: 'kJ' };
    return { val: joules.toFixed(1), unit: 'J' };
  }

  function _computeEnergyStats(energyPlots, powerPlots) {
    // Build power lookup: devkey|rank -> array of power plots (keep all, not just last).
    var pwMap = {};
    powerPlots.forEach(function(p) {
      var key = p.devkey + '|' + p.rank;
      if (!pwMap[key]) pwMap[key] = [];
      pwMap[key].push(p);
    });

    function _powerStats(pwArr, sid) {
      // Aggregate min/avg/max across all matching power plots for this source.
      var sumAvg = 0, mn = Infinity, mx = -Infinity, cnt = 0;
      pwArr.forEach(function(pw) {
        var pwTi = (COMPARE_MODE && pw.sources) ? pw.sources.indexOf(sid) : 0;
        if (pwTi < 0) return;
        var pwTr = pw.data[pwTi] || pw.data[0];
        if (!pwTr || !pwTr.y || !pwTr.y.length) return;
        var s = 0, n = 0;
        pwTr.y.forEach(function(v) {
          if (v == null || !isFinite(v)) return;
          s += v; n++;
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        });
        if (!n) return;
        sumAvg += s / n;
        cnt++;
      });
      if (!cnt) return { avgPower: null, minPower: null, maxPower: null };
      return { avgPower: sumAvg / cnt, minPower: mn, maxPower: mx };
    }

    var stats = [];
    var energySeen = {};  // track which devkey|rank|sid combos came from energyPlots
    energyPlots.forEach(function(p) {
      var pwArr = pwMap[p.devkey + '|' + p.rank] || [];
      var srcList = (COMPARE_MODE && p.sources) ? p.sources : ['s0'];
      srcList.forEach(function(sid, ti) {
        var tr = p.data[ti] || p.data[0];
        if (!tr || !tr.y || !tr.y.length) return;
        // Counters are relative to the sampling start: the run energy is the
        // last finite sample.
        var totalEnergy = null;
        for (var k = tr.y.length - 1; k >= 0; k--) {
          if (tr.y[k] != null && isFinite(tr.y[k])) { totalEnergy = tr.y[k]; break; }
        }
        if (totalEnergy === null) return;
        var pw = _powerStats(pwArr, sid);
        energySeen[p.devkey + '|' + p.rank + '|' + sid] = true;
        stats.push({ devkey: p.devkey, device: p.device, rank: p.rank, sourceId: sid,
                     totalEnergy: totalEnergy,
                     avgPower: pw.avgPower, minPower: pw.minPower, maxPower: pw.maxPower });
      });
    });

    // Also include devices that have power_usage but no energy counter, so they
    // appear in the power chart even without energy data.
    powerPlots.forEach(function(p) {
      var srcList = (COMPARE_MODE && p.sources) ? p.sources : ['s0'];
      srcList.forEach(function(sid) {
        if (energySeen[p.devkey + '|' + p.rank + '|' + sid]) return;
        energySeen[p.devkey + '|' + p.rank + '|' + sid] = true;
        var pwArr = pwMap[p.devkey + '|' + p.rank] || [];
        var pw = _powerStats(pwArr, sid);
        if (pw.avgPower == null) return;
        stats.push({ devkey: p.devkey, device: p.device, rank: p.rank, sourceId: sid,
                     totalEnergy: null,
                     avgPower: pw.avgPower, minPower: pw.minPower, maxPower: pw.maxPower });
      });
    });

    return stats;
  }

  // Build per-source aggregate KPI values; returns { totalJ, peakW, peakDevice, peakRank, totalAvgW }
  function _energyColStats(sStats) {
    var totalJ = sStats.reduce(function(a, s) { return a + (s.totalEnergy || 0); }, 0);
    var peakEntry = null;
    sStats.forEach(function(s) {
      if (s.maxPower != null && (peakEntry === null || s.maxPower > peakEntry.maxPower))
        peakEntry = s;
    });
    var ap = sStats.filter(function(s) { return s.avgPower != null; });
    var totalAvgW = ap.length ? ap.reduce(function(a, s) { return a + s.avgPower; }, 0) : null;
    return {
      totalJ: totalJ,
      peakW: peakEntry ? peakEntry.maxPower : null,
      peakDevice: peakEntry ? peakEntry.device : null,
      peakRank: peakEntry ? peakEntry.rank : null,
      totalAvgW: totalAvgW,
    };
  }

  function _buildEnergyKpiRow(stats, opts) {
    opts = opts || {};
    var row = document.createElement('div');
    row.className = 'energy-kpi-row';

    // tooltip = shown on hover via CSS data-tip; adds cursor:help + ⓘ indicator
    function makeTile(val, unit, label, tooltip) {
      var tile = document.createElement('div');
      tile.className = 'energy-kpi-tile' + (tooltip ? ' energy-kpi-tile--tip' : '');
      if (tooltip) tile.setAttribute('data-tip', tooltip);
      var vEl = document.createElement('div');
      vEl.className = 'energy-kpi-value';
      vEl.innerHTML = val + '<span class="energy-kpi-unit"> ' + unit + '</span>';
      tile.appendChild(vEl);
      var lEl = document.createElement('div');
      lEl.className = 'energy-kpi-label';
      lEl.textContent = label + (tooltip ? ' ⓘ' : '');
      tile.appendChild(lEl);
      return tile;
    }

    function peakTooltip(c) {
      if (!c.peakDevice) return null;
      var loc = (c.peakRank !== null && c.peakRank !== 'none')
        ? c.peakDevice + '  (rank ' + c.peakRank + ')'
        : c.peakDevice;
      return 'Highest instantaneous power sample. Observed on: ' + loc;
    }

    var avgPowerTip = opts.avgTip || 'Sum of per-device average power. Approximates total system draw during the run.';


    if (COMPARE_MODE && SOURCES.length > 1) {
      var bySource = {};
      stats.forEach(function(s) {
        if (!bySource[s.sourceId]) bySource[s.sourceId] = [];
        bySource[s.sourceId].push(s);
      });
      SOURCES.forEach(function(src) {
        var sStats = bySource[src.id];
        if (!sStats || !sStats.length) return;
        var col = document.createElement('div');
        col.className = 'energy-kpi-source-col';
        var srcLbl = document.createElement('div');
        srcLbl.className = 'energy-kpi-source-label';
        srcLbl.style.borderColor = src.color;
        srcLbl.style.color = src.color;
        var dot = document.createElement('span');
        dot.className = 'src-dot';
        dot.style.background = src.color;
        srcLbl.appendChild(dot);
        srcLbl.appendChild(document.createTextNode(src.label));
        col.appendChild(srcLbl);
        var c = _energyColStats(sStats);
        var fmt = _fmtEnergy(c.totalJ);
        col.appendChild(makeTile(fmt.val, fmt.unit, opts.totalLabel || 'Total Energy'));
        if (c.peakW != null)
          col.appendChild(makeTile(c.peakW.toFixed(1), 'W', 'Peak Power', peakTooltip(c)));
        if (c.totalAvgW != null)
          col.appendChild(makeTile(c.totalAvgW.toFixed(1), 'W', opts.avgLabel || 'Avg System Power', avgPowerTip));
        row.appendChild(col);
      });
    } else {
      var c = _energyColStats(stats);
      var fmt = _fmtEnergy(c.totalJ);
      row.appendChild(makeTile(fmt.val, fmt.unit, opts.totalLabel || 'Total Energy (all devices)'));
      if (c.peakW != null)
        row.appendChild(makeTile(c.peakW.toFixed(1), 'W', 'Peak Power Observed', peakTooltip(c)));
      if (c.totalAvgW != null)
        row.appendChild(makeTile(c.totalAvgW.toFixed(1), 'W', opts.avgLabel || 'Avg System Power', avgPowerTip));
    }
    return row;
  }

  // Sort devices by rank (numerically) then device name; build rank-band shapes for MPI grouping.
  function _energyDevOrder(stats) {
    var devOrder = [], devSeen = {};
    stats.forEach(function(s) {
      if (!devSeen[s.devkey]) {
        devSeen[s.devkey] = true;
        devOrder.push({ devkey: s.devkey, device: s.device, rank: s.rank });
      }
    });
    devOrder.sort(function(a, b) {
      if (a.rank === 'none' && b.rank === 'none') return a.device.localeCompare(b.device);
      if (a.rank === 'none') return -1;
      if (b.rank === 'none') return 1;
      var dr = parseInt(a.rank, 10) - parseInt(b.rank, 10);
      return dr !== 0 ? dr : a.device.localeCompare(b.device);
    });
    return devOrder;
  }

  // Returns { shapes, annotations } for alternating rank-group background bands.
  function _rankBandLayout(devOrder, hasMpi) {
    if (!hasMpi) return { shapes: [], annotations: [] };
    var groups = [], cur = null;
    devOrder.forEach(function(d, i) {
      if (d.rank !== (cur && cur.rank)) {
        cur = { rank: d.rank, start: i, end: i };
        groups.push(cur);
      } else { cur.end = i; }
    });
    var bandFills = ['rgba(200,215,245,0.55)', 'rgba(235,240,255,0.2)'];
    var shapes = groups.map(function(g, gi) {
      return {
        type: 'rect', layer: 'below',
        xref: 'paper', x0: 0, x1: 1,
        yref: 'y',
        y0: g.start - 0.5, y1: g.end + 0.5,
        fillcolor: bandFills[gi % 2],
        line: { width: 0 },
      };
    });
    var annotations = groups.filter(function(g) { return g.rank !== 'none'; }).map(function(g) {
      return {
        xref: 'paper', x: 1.01,
        yref: 'y', y: (g.start + g.end) / 2,
        text: '<b>Rank ' + g.rank + '</b>',
        showarrow: false,
        font: { size: 10, color: '#374151' },
        xanchor: 'left', yanchor: 'middle',
      };
    });
    return { shapes: shapes, annotations: annotations };
  }

  // Nudge the modebar left so it doesn't overlap the plot's right edge.
  function _nudgeModebar(el) {
    var mb = el.querySelector('.modebar');
    if (mb) mb.style.right = '20px';
  }

  function _renderEnergyBarChart(el, stats, mode) {
    var hasMpi = stats.some(function(s) { return s.rank !== 'none'; });
    var devOrder = _energyDevOrder(stats);
    function devLabel(d) {
      return (hasMpi && d.rank !== 'none') ? d.device + ' (rank ' + d.rank + ')' : d.device;
    }
    var yLabels = devOrder.map(devLabel);
    var leftMargin = Math.min(300, Math.max(140,
      yLabels.reduce(function(m, l) { return Math.max(m, l.length * 7); }, 0)));
    var chartH = Math.max(260, 48 * devOrder.length + 100);
    var bands = _rankBandLayout(devOrder, hasMpi);

    var srcList = (COMPARE_MODE && SOURCES.length > 1)
      ? SOURCES.filter(function(src) { return stats.some(function(s) { return s.sourceId === src.id; }); })
      : [{ id: 's0', label: null, color: '#6081ff' }];

    // In single-file MPI mode: colour each bar by its rank using the blue scale.
    var blueScale = ['#6081ff', '#3a5fd0', '#1e42a8', '#8099ff', '#9fb8ff',
                     '#c0d0ff', '#4a6fdf', '#2a4fb8', '#7090f0', '#aac0ff'];
    var rankBarColors = null;
    if (hasMpi && !(COMPARE_MODE && SOURCES.length > 1)) {
      var _rankIdx = {}, _ri = 0;
      devOrder.forEach(function(d) {
        if (_rankIdx[d.rank] === undefined) _rankIdx[d.rank] = _ri++;
      });
      rankBarColors = devOrder.map(function(d) {
        return blueScale[_rankIdx[d.rank] % blueScale.length];
      });
    }

    var traces = [];
    var layout = {
      margin: { l: leftMargin, r: hasMpi ? 68 : 20, t: 40, b: 50 },
      height: chartH,
      hovermode: 'closest',
      barmode: 'group',
      showlegend: COMPARE_MODE && SOURCES.length > 1,
      legend: { orientation: 'h', y: -0.15, x: 0, xanchor: 'left', font: { size: 11 } },
      shapes: bands.shapes,
      annotations: bands.annotations,
      yaxis: {
        automargin: true,
        autorange: 'reversed',
        categoryorder: 'array',
        categoryarray: yLabels,
      },
    };

    if (mode === 'energy') {
      // Aggregate energy across all matching stats (handles multiple docs per device).
      function energyFor(d, srcId) {
        var matching = stats.filter(function(st) {
          return st.devkey === d.devkey && st.sourceId === srcId && st.totalEnergy != null;
        });
        if (!matching.length) return null;
        return matching.reduce(function(a, st) { return a + st.totalEnergy; }, 0);
      }
      var allJ = [];
      srcList.forEach(function(src) {
        devOrder.forEach(function(d) {
          var e = energyFor(d, src.id);
          if (e != null) allJ.push(e);
        });
      });
      var maxJ = allJ.length ? Math.max.apply(null, allJ) : 0;
      var scale = maxJ >= 1e6 ? 1e6 : maxJ >= 1000 ? 1000 : 1;
      var unit  = maxJ >= 1e6 ? 'MJ' : maxJ >= 1000 ? 'kJ' : 'J';
      layout.xaxis = { title: { text: 'Energy [' + unit + ']' }, zeroline: true };
      srcList.forEach(function(src) {
        // Pre-compute rank totals for "X / Y total rank" tooltip.
        var rankTotalsJ = {};
        devOrder.forEach(function(d) {
          var e = energyFor(d, src.id);
          if (e != null) rankTotalsJ[d.rank] = (rankTotalsJ[d.rank] || 0) + e;
        });

        // Split bars into two traces: devices with energy data and power-only devices.
        var xVals = [], xNoData = [], custData = [], custNoData = [];
        devOrder.forEach(function(d) {
          var e = energyFor(d, src.id);
          if (e != null) {
            var fmt = _fmtEnergy(e);
            var fmtRank = _fmtEnergy(rankTotalsJ[d.rank] || 0);
            xVals.push(e / scale);
            xNoData.push(null);
            custData.push(fmt.val + ' ' + fmt.unit + ' / ' + fmtRank.val + ' ' + fmtRank.unit + ' (rank total)');
            custNoData.push(null);
          } else {
            xVals.push(null);
            xNoData.push(0);
            custData.push(null);
            custNoData.push('no energy counter');
          }
        });
        var namePart = src.label ? src.label + ': ' : '';
        traces.push({
          type: 'bar', orientation: 'h',
          name: src.label || 'Energy',
          x: xVals, y: yLabels,
          marker: { color: rankBarColors || src.color },
          hovertemplate: '<b>%{y}</b><br>' + namePart + '%{customdata}<extra></extra>',
          customdata: custData,
        });
        // Stub trace for power-only devices (gray, dotted outline).
        var hasNoData = xNoData.some(function(v) { return v !== null; });
        if (hasNoData) {
          traces.push({
            type: 'bar', orientation: 'h',
            name: 'no energy data',
            showlegend: false,
            x: xNoData, y: yLabels,
            width: 0.6,
            marker: { color: '#f1f5f9', line: { color: '#94a3b8', width: 1.5 } },
            hovertemplate: '<b>%{y}</b><br>no energy counter available<extra></extra>',
            customdata: custNoData,
          });
        }
      });

    } else {
      // Power mode — avg bar + error_x whiskers showing [min, max] range, same in single & compare.
      // Aggregate across all matching stats (handles multiple docs per device).
      function powerFor(d, srcId) {
        var matching = stats.filter(function(st) {
          return st.devkey === d.devkey && st.sourceId === srcId && st.avgPower != null;
        });
        if (!matching.length) return null;
        var sumAvg = 0, mn = Infinity, mx = -Infinity;
        matching.forEach(function(st) {
          sumAvg += st.avgPower;
          if (st.minPower != null && st.minPower < mn) mn = st.minPower;
          if (st.maxPower != null && st.maxPower > mx) mx = st.maxPower;
        });
        return { avg: sumAvg / matching.length,
                 min: isFinite(mn) ? mn : sumAvg / matching.length,
                 max: isFinite(mx) ? mx : sumAvg / matching.length };
      }
      layout.xaxis = { title: { text: 'Power [W]' }, zeroline: true };
      srcList.forEach(function(src) {
        var xAvg     = [], errPlus = [], errMinus = [], custData = [];
        devOrder.forEach(function(d) {
          var pw = powerFor(d, src.id);
          var avg = pw ? pw.avg : 0;
          var mn  = pw ? pw.min : avg;
          var mx  = pw ? pw.max : avg;
          xAvg.push(avg);
          errMinus.push(avg - mn);
          errPlus.push(mx - avg);
          if (!pw) { custData.push('n/a'); return; }
          custData.push('avg ' + avg.toFixed(1) + ' | min ' + mn.toFixed(1) + ' | max ' + mx.toFixed(1) + ' W');
        });
        traces.push({
          type: 'bar', orientation: 'h',
          name: src.label || 'Avg Power',
          x: xAvg, y: yLabels,
          marker: { color: rankBarColors || src.color },
          error_x: {
            type: 'data', symmetric: false,
            array: errPlus, arrayminus: errMinus,
            visible: true, color: '#1e293b',
            thickness: 1.5, width: 5,
          },
          hovertemplate: '<b>%{y}</b><br>' + (src.label ? src.label + ': ' : '') + '%{customdata}<extra></extra>',
          customdata: custData,
        });
      });
      layout.showlegend = COMPARE_MODE && SOURCES.length > 1;
    }

    Plotly.newPlot(el, traces, layout, {
      responsive: true, displayModeBar: true,
      modeBarButtonsToRemove: ['select2d', 'lasso2d', 'autoScale2d', 'toImage'],
      modeBarButtonsToAdd: [_dlBtnNoData], displaylogo: false,
    });
    _nudgeModebar(el);
  }

  function _renderRankChart(el, stats) {
    var ranks = [], rankSeen = {};
    stats.forEach(function(s) {
      if (!rankSeen[s.rank]) { rankSeen[s.rank] = true; ranks.push(s.rank); }
    });
    ranks.sort(function(a, b) {
      if (a === 'none') return -1; if (b === 'none') return 1;
      return parseInt(a, 10) - parseInt(b, 10);
    });
    var rankLabels = ranks.map(function(r) { return r === 'none' ? 'All' : 'Rank ' + r; });

    // Scale on max rank total (stack height) so the unit fits the tallest bar
    var srcIds = (COMPARE_MODE && SOURCES.length > 1)
      ? SOURCES.map(function(s) { return s.id; }) : ['s0'];
    var allTotals = [];
    ranks.forEach(function(r) {
      srcIds.forEach(function(sid) {
        allTotals.push(stats.filter(function(s) { return s.rank === r && s.sourceId === sid; })
                            .reduce(function(a, s) { return a + (s.totalEnergy || 0); }, 0));
      });
    });
    var maxTot = allTotals.length ? Math.max.apply(null, allTotals) : 0;
    var scale = maxTot >= 1e6 ? 1e6 : maxTot >= 1000 ? 1000 : 1;
    var unit  = maxTot >= 1e6 ? 'MJ' : maxTot >= 1000 ? 'kJ' : 'J';

    var traces = [];
    var barmode = 'stack';

    if (COMPARE_MODE && SOURCES.length > 1) {
      // Compare mode: one grouped bar per source (total energy all devices per rank)
      barmode = 'group';
      var srcList = SOURCES.filter(function(src) {
        return stats.some(function(s) { return s.sourceId === src.id; });
      });
      srcList.forEach(function(src) {
        var yVals = ranks.map(function(r) {
          return stats.filter(function(s) { return s.rank === r && s.sourceId === src.id; })
                      .reduce(function(a, s) { return a + (s.totalEnergy || 0); }, 0) / scale;
        });
        var custData = yVals.map(function(v) {
          var fmt = _fmtEnergy(v * scale); return fmt.val + ' ' + fmt.unit;
        });
        traces.push({
          type: 'bar', name: src.label || 'Energy',
          x: rankLabels, y: yVals,
          marker: { color: src.color },
          text: custData,
          textposition: 'outside',
          textfont: { color: src.color, size: 11 },
          cliponaxis: false,
          hovertemplate: '<b>%{x}</b><br>' + src.label + ': %{customdata}<extra></extra>',
          customdata: custData,
        });
      });
    } else {
      // Single mode: stacked bars by device name.
      // Use raw device names (no serial normalization) so each physical device
      // appears as its own coloured stack — avoids merging GPUs that share the
      // same base name but differ only in their hardware bus-ID suffix length.
      var devTypes = [], devTypeSeen = {};
      stats.forEach(function(s) {
        if (!devTypeSeen[s.device]) { devTypeSeen[s.device] = true; devTypes.push(s.device); }
      });
      devTypes.sort();

      // Pre-compute per-rank totals for the "X / Y (rank total)" tooltip.
      var rankTotalsJ = {};
      ranks.forEach(function(r) {
        rankTotalsJ[r] = stats.filter(function(st) {
          return st.rank === r && st.sourceId === 's0' && st.totalEnergy != null;
        }).reduce(function(a, st) { return a + st.totalEnergy; }, 0);
      });

      // Blue-scale palette derived from HWS brand blue (#6081ff)
      var devColors = ['#6081ff', '#3a5fd0', '#1e42a8', '#8099ff', '#9fb8ff',
                       '#c0d0ff', '#4a6fdf', '#2a4fb8', '#7090f0', '#aac0ff'];

      devTypes.forEach(function(dev, di) {
        var yVals = ranks.map(function(r) {
          var total = stats.filter(function(st) {
            return st.rank === r && st.device === dev &&
                   st.sourceId === 's0' && st.totalEnergy != null;
          }).reduce(function(a, st) { return a + st.totalEnergy; }, 0);
          return total / scale;
        });
        var custData = ranks.map(function(r) {
          var total = stats.filter(function(st) {
            return st.rank === r && st.device === dev &&
                   st.sourceId === 's0' && st.totalEnergy != null;
          }).reduce(function(a, st) { return a + st.totalEnergy; }, 0);
          if (total === 0) return 'n/a';
          var fmt = _fmtEnergy(total);
          var fmtRank = _fmtEnergy(rankTotalsJ[r] || 0);
          return fmt.val + ' ' + fmt.unit + ' / ' + fmtRank.val + ' ' + fmtRank.unit + ' (rank total)';
        });
        traces.push({
          type: 'bar', name: dev,
          x: rankLabels, y: yVals,
          marker: { color: devColors[di % devColors.length] },
          hovertemplate: '<b>%{x}</b> — ' + dev + ': %{customdata}<extra></extra>',
          customdata: custData,
        });
      });
    }

    // Annotations: rank-total label on top of each stacked bar (single mode only).
    var stackAnnotations = [];
    if (!(COMPARE_MODE && SOURCES.length > 1)) {
      ranks.forEach(function(r, ri) {
        var total = (typeof rankTotalsJ !== 'undefined' && rankTotalsJ[r]) || 0;
        if (!total) return;
        var fmt = _fmtEnergy(total);
        stackAnnotations.push({
          x: rankLabels[ri],
          y: total / scale,
          text: fmt.val + ' ' + fmt.unit,
          xanchor: 'center', yanchor: 'bottom',
          showarrow: false,
          font: { size: 11, color: '#1e293b', weight: 600 },
          yshift: 4,
        });
      });
    }

    Plotly.newPlot(el, traces, {
      margin: { l: 60, r: 20, t: 40, b: 60 },
      height: Math.max(300, 55 * ranks.length + 120),
      yaxis: { title: { text: 'Energy [' + unit + ']' } },
      xaxis: {},
      hovermode: 'closest',
      barmode: barmode,
      showlegend: true,
      annotations: stackAnnotations,
      legend: { orientation: 'h', y: -0.25, x: 0, xanchor: 'left', font: { size: 11 } },
    }, {
      responsive: true, displayModeBar: true,
      modeBarButtonsToRemove: ['select2d', 'lasso2d', 'autoScale2d', 'toImage'],
      modeBarButtonsToAdd: [_dlBtnNoData], displaylogo: false,
    });
    _nudgeModebar(el);
  }

  // ── Energy Dashboard: HPE Cray PM counters ───────────────────────────────
  // Only reached when CRAY (injected) is non-empty; the vendor path above is
  // untouched. Cray energy counters are cumulative since boot, so run energy is
  // the counter delta. power.energy / power.power are whole-node values.

  var _energyMode = 'vendor';  // 'vendor' | 'cray' | 'compare'; kept across tab switches
  var _CRAY_COMP_RE = /^(accel|cpu|memory)(\d*)_(energy|power)$/;

  function _energyChartBlock(container, title) {
    var block = document.createElement('div');
    block.className = 'energy-chart-block';
    var ttl = document.createElement('div');
    ttl.className = 'energy-section-title';
    ttl.textContent = title;
    block.appendChild(ttl);
    var plotEl = document.createElement('div');
    plotEl.className = 'energy-plot-div';
    block.appendChild(plotEl);
    container.appendChild(block);
    return plotEl;
  }

  function _energyModeBar(hasVendor) {
    var bar = document.createElement('div');
    bar.className = 'energy-mode-bar';
    var tg = document.createElement('div');
    tg.className = 'energy-mode-toggle';
    [['vendor', 'Vendor API'], ['cray', 'Cray PM'], ['compare', 'Cray vs Vendor']].forEach(function(m) {
      var b = document.createElement('button');
      b.textContent = m[1];
      if (_energyMode === m[0]) b.className = 'active';
      if (!hasVendor && m[0] !== 'cray') {
        b.disabled = true;
        b.title = 'No vendor API power/energy samples in this report';
      }
      b.addEventListener('click', function() {
        if (_energyMode === m[0]) return;
        _energyMode = m[0];
        applyView(_activeViewIdx);
      });
      tg.appendChild(b);
    });
    bar.appendChild(tg);
    var unverified = CRAY.some(function(c) { return c.verified !== true && c.links.length; });
    var cap = document.createElement('div');
    cap.className = 'energy-mode-caption';
    var txt = {
      vendor: 'Vendor API samples per device (power_total_energy_consumed/_consumption, power_usage). ' +
              'HPE Cray PM counters are not included.',
      cray: 'HPE Cray PM counters. Run energy = counter delta (last − first sample). ' +
            '"node (total)" covers the whole node and includes all components; accelN / cpu / memory ' +
            'are subsets; "other" = node − Σ components.',
      compare: 'Cray PM counters vs vendor API. Node row: Cray node total vs Σ of all vendor devices ' +
               'on the node\'s ranks. accelN ↔ GPU pairing from device_correlation_hints' +
               (unverified ? ' — <b>UNVERIFIED mapping</b>' : '') +
               '. Time axes are each sampler\'s own relative time.',
    }[_energyMode];
    cap.innerHTML = txt;
    bar.appendChild(cap);
    return bar;
  }

  function _plotTrace(p, sid) {
    var ti = (COMPARE_MODE && p.sources) ? p.sources.indexOf(sid) : 0;
    if (ti < 0) return null;
    var tr = p.data[ti];
    return (tr && tr.y && tr.y.length) ? tr : null;
  }

  function _counterDelta(y) {
    var first = null, last = null;
    for (var i = 0; i < y.length; i++) {
      var v = y[i];
      if (v == null || !isFinite(v)) continue;
      if (first === null) first = v;
      last = v;
    }
    if (first === null || last < first) return null;  // missing or counter reset
    return last - first;
  }

  function _seriesStats(y) {
    var s = 0, n = 0, mn = Infinity, mx = -Infinity;
    y.forEach(function(v) {
      if (v == null || !isFinite(v)) return;
      s += v; n++;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    });
    return n ? { avg: s / n, min: mn, max: mx } : null;
  }

  // One entry per physical node per source: ranks sharing a node report identical
  // counters (same 'startup' timestamp), so they are merged.
  function _crayNodes() {
    var nodes = [], byKey = {};
    CRAY.forEach(function(c) {
      var k = c.sourceId + '|' + (c.nodeKey != null ? 'n' + c.nodeKey : 'd' + c.devkey);
      var n = byKey[k];
      if (!n) { n = byKey[k] = { c: c, sourceId: c.sourceId, ranks: [], links: [] }; nodes.push(n); }
      else if (c.rank !== 'none' && parseInt(c.rank, 10) < parseInt(n.c.rank, 10)) n.c = c;
      n.ranks.push(c.rank);
      c.links.forEach(function(l) {
        var lk = {};
        Object.keys(l).forEach(function(k) { lk[k] = l[k]; });
        lk.rank = c.rank;  // vendor device lives on the rank that reported the hint
        n.links.push(lk);
      });
    });
    nodes.forEach(function(n) {
      if (n.ranks.length < 2) return;
      n.links.forEach(function(l) {
        if (l.vendorDevice) l.vendorDevice += ' @rank ' + l.rank;
      });
    });
    return nodes;
  }

  function _computeCrayStats() {
    var out = [];
    _crayNodes().forEach(function(n) {
      var c = n.c, sid = n.sourceId;
      var series = {};  // 'node' | 'accel0' | 'cpu' | ... -> { energy: trace, power: trace }
      PLOTS.forEach(function(p) {
        if (p.devkey !== c.devkey || p.group !== 'power') return;
        var name, kind;
        if (p.metric === 'energy' || p.metric === 'power') { name = 'node'; kind = p.metric; }
        else {
          var m = _CRAY_COMP_RE.exec(p.metric);
          if (!m) return;
          name = m[1] + m[2]; kind = m[3];
        }
        var tr = _plotTrace(p, sid);
        if (!tr) return;
        (series[name] = series[name] || {})[kind] = tr;
      });
      // cpu_* is the aggregate of cpuN_* — keep only one of them.
      if (Object.keys(series).some(function(k) { return /^cpu\d+$/.test(k); })) delete series.cpu;
      var accelLink = {};
      n.links.forEach(function(l) { if (l.vendorDevkey) accelLink['accel' + l.accel] = l; });
      var ranksTag = n.ranks.length > 1 ? ' (ranks ' + n.ranks.join(',') + ')' : '';
      var compSum = 0, compHasE = false, nodeSt = null;
      Object.keys(series).forEach(function(name) {
        var s = series[name];
        var e = s.energy ? _counterDelta(s.energy.y) : null;
        var pw = s.power ? _seriesStats(s.power.y) : null;
        if (e == null && !pw) return;
        var link = accelLink[name] || null;
        var st = {
          devkey: c.devkey + '|' + name,
          device: name === 'node' ? 'node (total)' + ranksTag
                                  : name + (link ? ' ≈ ' + link.vendorDevice : ''),
          rank: c.rank, sourceId: sid, totalEnergy: e,
          avgPower: pw ? pw.avg : null, minPower: pw ? pw.min : null, maxPower: pw ? pw.max : null,
          kind: name === 'node' ? 'node' : 'component', comp: name, ranks: n.ranks,
          crayDevkey: c.devkey,
          vendorDevkey: link ? link.vendorDevkey : null, vendorDevice: link ? link.vendorDevice : null,
          powerTrace: s.power || null,
        };
        if (st.kind === 'node') nodeSt = st;
        else if (e != null) { compSum += e; compHasE = true; }
        out.push(st);
      });
      if (nodeSt && nodeSt.totalEnergy != null && compHasE) {
        out.push({ devkey: c.devkey + '|other', device: 'other (node − components)',
                   rank: c.rank, sourceId: sid, totalEnergy: nodeSt.totalEnergy - compSum,
                   avgPower: null, minPower: null, maxPower: null,
                   kind: 'other', comp: 'other', ranks: n.ranks });
      }
    });
    return out;
  }

  function _buildCrayEnergy(container) {
    var stats = _computeCrayStats();
    var nodeStats = stats.filter(function(s) { return s.kind === 'node'; });
    var compStats = stats.filter(function(s) { return s.kind !== 'node'; });
    container.appendChild(_buildEnergyKpiRow(nodeStats, {
      totalLabel: 'Total Node Energy (Cray)',
      avgLabel: 'Avg Node Power (Cray)',
      avgTip: 'Sum over nodes of the average Cray node power (power.power).',
    }));
    var hasMpi = stats.some(function(s) { return s.rank !== 'none'; });
    var rankEl = hasMpi
      ? _energyChartBlock(container, (COMPARE_MODE && SOURCES.length > 1)
          ? 'Cray Node Energy by Rank'
          : 'Cray Node Energy by Rank  (stacked by component)')
      : null;
    var energyEl = _energyChartBlock(container, 'Cray Energy by Counter');
    var powerEl  = _energyChartBlock(container, 'Cray Power by Counter  (avg ± min/max W)');
    // Stacking components + "other" adds up to the node total without double counting.
    if (rankEl) _renderRankChart(rankEl, compStats.length ? compStats : nodeStats);
    _renderEnergyBarChart(energyEl, stats, 'energy');
    _renderEnergyBarChart(powerEl, stats.filter(function(s) { return s.kind !== 'other'; }), 'power');
  }

  function _buildCrayVsVendor(container) {
    var crayStats = _computeCrayStats();
    var vendorStats = _computeEnergyStats(
      PLOTS.filter(_isEnergyPlot),
      PLOTS.filter(function(p) { return p.group === 'power' && p.metric === 'power_usage'; }));
    var hasMpi = crayStats.some(function(s) { return s.rank !== 'none'; });
    var multiSrc = COMPARE_MODE && SOURCES.length > 1;
    var srcList = multiSrc
      ? SOURCES.filter(function(src) { return crayStats.some(function(s) { return s.sourceId === src.id; }); })
      : [{ id: 's0', label: null, color: '#6081ff' }];

    function agg(list) {
      if (!list.length) return null;
      var e = list.filter(function(s) { return s.totalEnergy != null; });
      var p = list.filter(function(s) { return s.avgPower != null; });
      return {
        e: e.length ? e.reduce(function(a, s) { return a + s.totalEnergy; }, 0) : null,
        avg: p.length ? p.reduce(function(a, s) { return a + s.avgPower; }, 0) / p.length : null,
        min: p.length ? Math.min.apply(null, p.map(function(s) { return s.minPower; })) : null,
        max: p.length ? Math.max.apply(null, p.map(function(s) { return s.maxPower; })) : null,
      };
    }
    function rankTag(s) { return (hasMpi && s.rank !== 'none') ? '  (rank ' + s.rank + ')' : ''; }

    // rows: { key, label }; vals[sid][key] = { cray, vendor } (agg objects or null)
    var rows = [], rowSeen = {}, vals = {};
    function addRow(key, label) { if (!rowSeen[key]) { rowSeen[key] = true; rows.push({ key: key, label: label }); } }
    srcList.forEach(function(src) {
      var v = vals[src.id] = {};
      crayStats.forEach(function(cs) {
        if (cs.sourceId !== src.id || cs.kind === 'other') return;
        var vend = null;
        if (cs.kind === 'node') {
          // Vendor side of a node: all vendor devices on the ranks sharing it, summed.
          var vs = vendorStats.filter(function(s) {
            return s.sourceId === src.id && cs.ranks.indexOf(s.rank) >= 0;
          });
          if (vs.length) {
            var ve = vs.filter(function(s) { return s.totalEnergy != null; });
            var vp = vs.filter(function(s) { return s.avgPower != null; });
            vend = {
              e: ve.length ? ve.reduce(function(a, s) { return a + s.totalEnergy; }, 0) : null,
              avg: vp.length ? vp.reduce(function(a, s) { return a + s.avgPower; }, 0) : null,
              min: null, max: null,  // sum of per-device extremes is not meaningful
            };
          }
          addRow(cs.devkey, 'node: Cray total ↔ Σ vendor' + rankTag(cs));
        } else {
          if (cs.vendorDevkey) {
            vend = agg(vendorStats.filter(function(s) {
              return s.sourceId === src.id && s.devkey === cs.vendorDevkey;
            }));
          }
          addRow(cs.devkey, cs.comp + (cs.vendorDevice ? ' ↔ ' + cs.vendorDevice : '  (Cray only)') + rankTag(cs));
        }
        v[cs.devkey] = { cray: agg([cs]), vendor: vend };
      });
    });
    // Node rows first, then components, ordered by rank.
    rows.sort(function(a, b) {
      var an = /\|node$/.test(a.key) ? 0 : 1, bn = /\|node$/.test(b.key) ? 0 : 1;
      return an - bn || a.label.localeCompare(b.label, undefined, { numeric: true });
    });

    // ── KPIs ──
    function tile(val, unit, label, tip) {
      var t = document.createElement('div');
      t.className = 'energy-kpi-tile' + (tip ? ' energy-kpi-tile--tip' : '');
      if (tip) t.setAttribute('data-tip', tip);
      var vEl = document.createElement('div');
      vEl.className = 'energy-kpi-value';
      vEl.innerHTML = val + '<span class="energy-kpi-unit"> ' + unit + '</span>';
      t.appendChild(vEl);
      var lEl = document.createElement('div');
      lEl.className = 'energy-kpi-label';
      lEl.textContent = label + (tip ? ' ⓘ' : '');
      t.appendChild(lEl);
      return t;
    }
    function pct(v) { return (v >= 0 ? '+' : '') + v.toFixed(1); }
    var kpiRow = document.createElement('div');
    kpiRow.className = 'energy-kpi-row';
    srcList.forEach(function(src) {
      var v = vals[src.id], nodeC = 0, nodeV = 0, pairC = 0, pairV = 0, nPairs = 0;
      rows.forEach(function(r) {
        var x = v[r.key];
        if (!x) return;
        if (/\|node$/.test(r.key)) {
          if (x.cray && x.cray.e != null) nodeC += x.cray.e;
          if (x.vendor && x.vendor.e != null) nodeV += x.vendor.e;
        } else if (x.cray && x.vendor && x.cray.e != null && x.vendor.e != null) {
          pairC += x.cray.e; pairV += x.vendor.e; nPairs++;
        }
      });
      var parent = kpiRow;
      if (multiSrc) {
        parent = document.createElement('div');
        parent.className = 'energy-kpi-source-col';
        var lbl = document.createElement('div');
        lbl.className = 'energy-kpi-source-label';
        lbl.style.borderColor = src.color; lbl.style.color = src.color;
        var dot = document.createElement('span');
        dot.className = 'src-dot'; dot.style.background = src.color;
        lbl.appendChild(dot); lbl.appendChild(document.createTextNode(src.label));
        parent.appendChild(lbl);
        kpiRow.appendChild(parent);
      }
      var fc = _fmtEnergy(nodeC), fv = _fmtEnergy(nodeV);
      parent.appendChild(tile(fc.val, fc.unit, 'Cray Node Energy'));
      parent.appendChild(tile(fv.val, fv.unit, 'Σ Vendor Energy',
        'Sum of vendor API energy of all devices on the ranks of the Cray node(s).'));
      if (nodeC > 0)
        parent.appendChild(tile((100 * nodeV / nodeC).toFixed(1), '%', 'Vendor Coverage',
          'Σ vendor energy / Cray node energy. The rest is not seen by any vendor API (e.g. NIC, fans, VRM losses, uncovered CPUs/memory).'));
      if (nPairs && pairC > 0)
        parent.appendChild(tile(pct(100 * (pairV - pairC) / pairC), '%', 'Paired Δ Vendor vs Cray',
          'Over ' + nPairs + ' correlated accelN ↔ GPU pair(s): (Σ vendor − Σ Cray) / Σ Cray.'));
    });
    container.appendChild(kpiRow);

    // ── Grouped bars: Cray vs Vendor per row ──
    var yLabels = rows.map(function(r) { return r.label; });
    var leftMargin = Math.min(340, Math.max(160,
      yLabels.reduce(function(m, l) { return Math.max(m, l.length * 7); }, 0)));
    var chartH = Math.max(260, 30 * rows.length * Math.max(1, srcList.length) + 120);
    var cfg = {
      responsive: true, displayModeBar: true,
      modeBarButtonsToRemove: ['select2d', 'lasso2d', 'autoScale2d', 'toImage'],
      modeBarButtonsToAdd: [_dlBtnNoData], displaylogo: false,
    };
    function apiStyle(src, api) {
      var col = multiSrc ? src.color : (api === 'cray' ? '#6081ff' : '#f97316');
      var name = (multiSrc ? src.label + ' · ' : '') + (api === 'cray' ? 'Cray PM' : 'Vendor API');
      var marker = { color: col };
      if (api === 'vendor') {
        // bgcolor must be explicit: in the default 'replace' fillmode it is transparent.
        marker.pattern = { shape: '/', bgcolor: col, fgcolor: '#ffffff', solidity: 0.3 };
        if (multiSrc) marker.opacity = 0.8;
      }
      return { name: name, marker: marker };
    }
    function delta(x, key) {
      if (!x || !x.cray || !x.vendor || x.cray[key] == null || x.vendor[key] == null || !x.cray[key]) return '';
      return '<br>Δ vendor vs Cray: ' + pct(100 * (x.vendor[key] - x.cray[key]) / x.cray[key]) + ' %';
    }

    function renderBars(el, mode) {
      var traces = [], layout = {
        margin: { l: leftMargin, r: 20, t: 40, b: 50 }, height: chartH,
        hovermode: 'closest', barmode: 'group', showlegend: true,
        legend: { orientation: 'h', y: -0.15, x: 0, xanchor: 'left', font: { size: 11 } },
        yaxis: { automargin: true, autorange: 'reversed', categoryorder: 'array', categoryarray: yLabels },
      };
      var scale = 1, unit = 'J';
      if (mode === 'energy') {
        var maxJ = 0;
        srcList.forEach(function(src) {
          rows.forEach(function(r) {
            var x = vals[src.id][r.key];
            if (!x) return;
            ['cray', 'vendor'].forEach(function(api) {
              if (x[api] && x[api].e != null) maxJ = Math.max(maxJ, x[api].e);
            });
          });
        });
        scale = maxJ >= 1e6 ? 1e6 : maxJ >= 1000 ? 1000 : 1;
        unit  = maxJ >= 1e6 ? 'MJ' : maxJ >= 1000 ? 'kJ' : 'J';
        layout.xaxis = { title: { text: 'Energy [' + unit + ']' }, zeroline: true };
      } else {
        layout.xaxis = { title: { text: 'Power [W]' }, zeroline: true };
      }
      srcList.forEach(function(src) {
        ['cray', 'vendor'].forEach(function(api) {
          var xs = [], cust = [], ep = [], em = [], any = false;
          rows.forEach(function(r) {
            var x = vals[src.id][r.key], a = x && x[api];
            if (mode === 'energy') {
              if (a && a.e != null) {
                any = true;
                var f = _fmtEnergy(a.e);
                xs.push(a.e / scale);
                cust.push(f.val + ' ' + f.unit + delta(x, 'e'));
              } else { xs.push(null); cust.push(null); }
            } else {
              if (a && a.avg != null) {
                any = true;
                xs.push(a.avg);
                var mn = a.min != null ? a.min : a.avg, mx = a.max != null ? a.max : a.avg;
                em.push(a.avg - mn); ep.push(mx - a.avg);
                cust.push('avg ' + a.avg.toFixed(1) +
                  (a.min != null ? ' | min ' + mn.toFixed(1) + ' | max ' + mx.toFixed(1) : ' (Σ of device averages)') +
                  ' W' + delta(x, 'avg'));
              } else { xs.push(null); em.push(0); ep.push(0); cust.push(null); }
            }
          });
          if (!any) return;
          var st = apiStyle(src, api);
          var tr = {
            type: 'bar', orientation: 'h', name: st.name, x: xs, y: yLabels, marker: st.marker,
            customdata: cust,
            hovertemplate: '<b>%{y}</b><br>' + st.name + ': %{customdata}<extra></extra>',
          };
          if (mode === 'power') {
            tr.error_x = { type: 'data', symmetric: false, array: ep, arrayminus: em,
                           visible: true, color: '#1e293b', thickness: 1.5, width: 4 };
          }
          traces.push(tr);
        });
      });
      Plotly.newPlot(el, traces, layout, cfg);
      _nudgeModebar(el);
    }

    renderBars(_energyChartBlock(container, 'Energy: Cray PM vs Vendor API'), 'energy');
    renderBars(_energyChartBlock(container, 'Power: Cray PM vs Vendor API  (avg ± min/max W)'), 'power');

    // ── Time series: Cray accelN_power vs vendor power_usage ──
    // One chart per node. In comparison mode: one column per source, nodes
    // aligned by row (i-th node of each source side by side).
    var tsCols = (multiSrc && srcList.length > 1) ? srcList : [srcList[0] || { id: 's0' }];
    var tsWrap = document.createElement('div');
    tsWrap.style.display = 'grid';
    tsWrap.style.gridTemplateColumns = 'repeat(' + tsCols.length + ', minmax(0, 1fr))';
    tsWrap.style.gap = '1.5rem';
    container.appendChild(tsWrap);

    function line(name, tr, color, width, dash, group) {
      var t = { type: 'scatter', mode: 'lines', name: name, x: tr.x, y: tr.y,
                line: { color: color, width: width },
                hovertemplate: name + '<br>t: %{x:.3f} s<br>%{y:.1f} W<extra></extra>' };
      if (dash) t.line.dash = dash;
      if (group) t.legendgroup = group;
      return t;
    }
    function findTrace(devkey, metric, sid) {
      var found = null;
      PLOTS.forEach(function(p) {
        if (!found && p.devkey === devkey && p.group === 'power' && p.metric === metric)
          found = _plotTrace(p, sid);
      });
      return found;
    }
    function nodeTraces(ns, sid) {
      var traces = [], ci = 0;
      crayStats.forEach(function(cs) {
        if (cs.sourceId !== sid || cs.crayDevkey !== ns.crayDevkey ||
            cs.kind !== 'component' || !cs.powerTrace) return;
        var col = _CUSTOM_COLORS[ci++ % _CUSTOM_COLORS.length];
        traces.push(line('Cray ' + cs.comp, cs.powerTrace, col, 1.5, null, cs.devkey));
        var vt = cs.vendorDevkey ? findTrace(cs.vendorDevkey, 'power_usage', sid) : null;
        if (vt) traces.push(line(cs.vendorDevice, vt, col, 1.5, 'dash', cs.devkey));
      });
      if (ns.powerTrace) traces.push(line('Cray node (total)', ns.powerTrace, '#94a3b8', 1));
      // Node power cap only; accelN_power_cap is deliberately not shown.
      var cap = findTrace(ns.crayDevkey, 'power_cap', sid);
      if (cap) traces.push(line('Cray node power cap', cap, '#ef4444', 1.5, 'dot'));
      return traces;
    }

    var colNodes = tsCols.map(function(src) {
      return crayStats.filter(function(cs) { return cs.sourceId === src.id && cs.kind === 'node'; });
    });
    var nRows = Math.max.apply(null, colNodes.map(function(n) { return n.length; }).concat([0]));
    // Shared y range so side-by-side columns are directly comparable.
    var yMax = 0;
    var cells = colNodes.map(function(nodes, c) {
      return nodes.map(function(ns) {
        var tr = nodeTraces(ns, tsCols[c].id);
        tr.forEach(function(t) {
          t.y.forEach(function(v) { if (v != null && isFinite(v) && v > yMax) yMax = v; });
        });
        return { ns: ns, traces: tr };
      });
    });
    if (tsCols.length > 1) {
      tsCols.forEach(function(src) {
        var lbl = document.createElement('div');
        lbl.className = 'energy-kpi-source-label';
        lbl.style.borderColor = src.color; lbl.style.color = src.color;
        var dot = document.createElement('span');
        dot.className = 'src-dot'; dot.style.background = src.color;
        lbl.appendChild(dot);
        lbl.appendChild(document.createTextNode(src.label + ' — Power over Time'));
        tsWrap.appendChild(lbl);
      });
    }
    for (var r = 0; r < nRows; r++) {
      cells.forEach(function(col) {
        var cell = col[r];
        if (!cell) { tsWrap.appendChild(document.createElement('div')); return; }
        var ns = cell.ns;
        var where = ns.rank === 'none' ? ''
          : '  —  node of ' + (ns.ranks.length > 1 ? 'ranks ' + ns.ranks.join(',') : 'rank ' + ns.rank);
        var el = _energyChartBlock(tsWrap,
          'Power over Time' + where + ':  Cray PM (solid) vs Vendor API (dashed)');
        el.parentNode.style.minWidth = '0';
        Plotly.newPlot(el, cell.traces, {
          margin: { l: 65, r: 20, t: 30, b: 50 }, height: 440, hovermode: 'closest',
          xaxis: { title: { text: 'Time [s]' } },
          yaxis: { title: { text: 'Power [W]' }, range: yMax > 0 ? [0, yMax * 1.05] : undefined },
          showlegend: true,
          legend: { orientation: 'h', y: -0.2, x: 0, xanchor: 'left', font: { size: 11 } },
        }, cfg);
        _nudgeModebar(el);
      });
    }
  }

  function _buildEnergyDashboard() {
    document.querySelectorAll('.sampler-section').forEach(function(s) { s.style.display = 'none'; });
    var container = document.createElement('div');
    container.className = 'energy-dashboard-container';
    var mainEl = document.querySelector('.main');
    var tabBar  = document.getElementById('view-tabs');
    var refNode = tabBar ? tabBar.nextSibling : document.querySelector('.report-header').nextSibling;
    mainEl.insertBefore(container, refNode);

    if (CRAY.length) {
      var hasVendor = PLOTS.some(function(p) {
        return _isEnergyPlot(p) || (p.group === 'power' && p.metric === 'power_usage');
      });
      if (!hasVendor) _energyMode = 'cray';
      container.appendChild(_energyModeBar(hasVendor));
      if (_energyMode === 'cray') { _buildCrayEnergy(container); return; }
      if (_energyMode === 'compare') { _buildCrayVsVendor(container); return; }
    }

    var energyPlots = PLOTS.filter(_isEnergyPlot);
    var powerPlots = PLOTS.filter(function(p) {
      return p.group === 'power' && p.metric === 'power_usage';
    });
    var stats = _computeEnergyStats(energyPlots, powerPlots);

    container.appendChild(_buildEnergyKpiRow(stats));

    function chartBlock(title) {
      var block = document.createElement('div');
      block.className = 'energy-chart-block';
      var ttl = document.createElement('div');
      ttl.className = 'energy-section-title';
      ttl.textContent = title;
      block.appendChild(ttl);
      var plotEl = document.createElement('div');
      plotEl.className = 'energy-plot-div';
      block.appendChild(plotEl);
      container.appendChild(block);
      return plotEl;
    }

    var hasMpi = stats.some(function(s) { return s.rank !== 'none'; });
    var rankTitle = (COMPARE_MODE && SOURCES.length > 1)
      ? 'Total Energy by Rank'
      : 'Total Energy by Rank  (stacked by device)';
    var rankEl  = hasMpi ? chartBlock(rankTitle) : null;
    var energyEl = chartBlock('Total Energy by Device');
    var powerEl  = chartBlock('Power Draw by Device  (avg ± min/max W)');

    if (rankEl) _renderRankChart(rankEl, stats);
    _renderEnergyBarChart(energyEl, stats, 'energy');
    _renderEnergyBarChart(powerEl,  stats, 'power');
  }

  function _isGroupedMode(v) {
    var levels = Array.isArray(v.group_by) ? v.group_by : [v.group_by || 'device'];
    return !(levels.length === 1 && levels[0] === 'device');
  }

  function applyView(idx) {
    var v = VIEWS[idx];
    if (!v) return;
    _activeViewIdx = idx;
    var sidebarFilters = document.querySelector('.sidebar-filters');
    if (sidebarFilters) {
      sidebarFilters.classList.toggle('filters-disabled', !!v.energy);
      sidebarFilters.title = v.energy
        ? "Filters don't affect the Energy Dashboard — it always aggregates all data."
        : '';
    }
    var prevCustom = document.querySelector('.custom-view-container');
    if (prevCustom) prevCustom.remove();
    var prevEnergy = document.querySelector('.energy-dashboard-container');
    if (prevEnergy) {
      prevEnergy.querySelectorAll('.energy-plot-div').forEach(function(el) {
        if (el._fullLayout) Plotly.purge(el);
      });
      prevEnergy.remove();
    }
    _restoreToDevice();
    document.querySelectorAll('.view-tab').forEach(function(btn, i) {
      btn.classList.toggle('active', i === idx);
    });
    if (v.custom) {
      _buildCustomView();
      return;
    }
    if (v.energy) {
      _buildEnergyDashboard();
      return;
    }
    if (_isGroupedMode(v)) {
      var levels = Array.isArray(v.group_by) ? v.group_by : [v.group_by];
      document.querySelectorAll('.sampler-section').forEach(function(s) { s.style.display = 'none'; });
      var filteredCards = Array.from(document.querySelectorAll('.plot-card')).filter(function(card) {
        return _metricMatches(card, v.include_metrics);
      });
      var mainEl = document.querySelector('.main');
      var tabBar = document.getElementById('view-tabs');
      var refNode = tabBar ? tabBar.nextSibling : document.querySelector('.report-header').nextSibling;
      _buildNestedSections(filteredCards, levels, mainEl, refNode, levels.indexOf('rank') >= 0);
    }
    document.querySelectorAll('.plots-grid').forEach(function(grid) {
      grid.style.gridTemplateColumns = v.columns ? 'repeat(' + v.columns + ', 1fr)' : '';
    });
    applyFilters();
    // Re-apply event selection to any cards that were cached while hidden on
    // another tab. Skip when single-file events are at their default (on) so the
    // single-file render path stays untouched.
    if (COMPARE_MODE || !getChecked('eventsrc').has('s0')) _applyAllPlotEvents();
    // Defer resize to next frame so the browser has recalculated grid layout first.
    // Only resize overview cards — the modal manages its own Plotly instance.
    requestAnimationFrame(function() {
      document.querySelectorAll('.plot-card:not(.hidden) .plot-div').forEach(function(el) {
        if (el._fullLayout) Plotly.Plots.resize(el);
      });
    });
  }

  // ── Lazy plot rendering with an LRU render budget ────────────────────────
  // Only plots near the viewport are rendered. Rendered plots are kept in an
  // LRU cache; once the live-instance count exceeds MAX_RENDERED, the
  // least-recently-seen offscreen plots are purged (and re-rendered on demand
  // if revisited). Currently-visible plots are never evicted. Zoom/pan state is
  // preserved across eviction.
  var MAX_RENDERED = 60;            // cap on live Plotly instances
  var RENDER_MARGIN = '300px 0px';  // pre-render just outside the viewport
  var _rendered = new Set();        // plot ids with a live instance
  var _visibleIds = new Set();      // plot ids currently intersecting (never evicted)
  var _lru = [];                    // rendered ids, oldest-first ... most-recent-last

  function _touch(id) {
    var i = _lru.indexOf(id);
    if (i !== -1) _lru.splice(i, 1);
    _lru.push(id);
  }

  function _renderCard(el) {
    var p = plotMap[el.id];
    if (!p) return;
    // Bake the current source visibility + event selection into the single
    // newPlot call so each render is ONE redraw (not newPlot+restyle+relayout).
    var data = p.data, layout = p.layout;
    if (COMPARE_MODE) {
      var checked = getChecked('source');
      data = p.data.map(function(tr, i) {
        var t = Object.assign({}, tr);
        if (p.sources) t.visible = checked.has(p.sources[i]);
        return t;
      });
      var ev = _plotEventLayout(p, true);
      layout = Object.assign({}, p.layout, { shapes: ev.shapes, annotations: ev.annotations });
    } else if (!getChecked('eventsrc').has('s0')) {
      // Single-file with events toggled off: render without the baked events.
      layout = Object.assign({}, p.layout, { shapes: [], annotations: [] });
    }
    Plotly.newPlot(el, data, layout, {
      responsive: true,
      displayModeBar: true,
      modeBarButtonsToRemove: ['select2d', 'lasso2d', 'autoScale2d', 'toImage'],
      modeBarButtonsToAdd: [_dlBtn],
      displaylogo: false,
    }).then(function () {
      if (el._savedView) Plotly.relayout(el, el._savedView);
    });
    _rendered.add(el.id);
    _touch(el.id);
    _enforceBudget();
  }

  function _evictCard(el) {
    var fl = el._fullLayout, sv = {};
    if (fl && fl.xaxis && fl.xaxis.autorange === false) sv['xaxis.range'] = fl.xaxis.range.slice();
    if (fl && fl.yaxis && fl.yaxis.autorange === false) sv['yaxis.range'] = fl.yaxis.range.slice();
    el._savedView = Object.keys(sv).length ? sv : null;
    Plotly.purge(el);
    _rendered.delete(el.id);
  }

  function _enforceBudget() {
    var i = 0;
    while (_rendered.size > MAX_RENDERED && i < _lru.length) {
      var id = _lru[i];
      if (_visibleIds.has(id) || !_rendered.has(id)) { i++; continue; }
      var el = document.getElementById(id);
      if (el) _evictCard(el);
      _lru.splice(i, 1);            // drop evicted id; do not advance i
    }
  }

  var _renderObserver = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      var el = entry.target, id = el.id;
      if (entry.isIntersecting) {
        _visibleIds.add(id);
        if (_rendered.has(id)) { _touch(id); }
        else { _renderCard(el); }
      } else {
        _visibleIds.delete(id);
      }
    });
  }, { root: null, rootMargin: RENDER_MARGIN, threshold: 0 });

  function renderPlots() {
    document.querySelectorAll('.plot-div').forEach(function (el) {
      _renderObserver.observe(el);
    });
  }

  function getChecked(cat) {
    var cbs = document.querySelectorAll('input[data-cat="' + cat + '"]:checked');
    var s = new Set();
    cbs.forEach(function (cb) { s.add(cb.value); });
    return s;
  }

  // ── Comparison mode: per-source trace visibility + dynamic events ────────
  // Show/hide each trace of an overview plot according to the Source filter.
  function _applySourceVisibility(el, p) {
    if (!COMPARE_MODE || !el || !el._fullLayout || !p || !p.sources) return;
    var checked = getChecked('source');
    Plotly.restyle(el, { visible: p.sources.map(function(sid) { return checked.has(sid); }) });
  }

  // Build {shapes, annotations} for the events of the selected sources on a plot.
  // rotate=true → overview style (vertical labels); false → modal style.
  function _plotEventLayout(p, rotate) {
    var sel = getChecked('eventsrc');
    var all = [];
    if (COMPARE_MODE && p.sources) {
      p.sources.forEach(function(sid) {
        if (!sel.has(sid)) return;
        var color = _sourceById[sid] ? _sourceById[sid].color : '#6081ff';
        ((p.eventsBySource || {})[sid] || []).forEach(function(ev) { all.push([ev[0], ev[1], color, color]); });
      });
    } else {
      // Single-file: one implicit source 's0', gray styling (matches the baked look).
      if (sel.has('s0')) {
        (p.events || []).forEach(function(ev) {
          all.push([ev[0], ev[1], 'rgba(120,120,120,0.55)', 'rgba(80,80,80,0.9)']);
        });
      }
    }
    if (all.length === 0) return { shapes: [], annotations: [] };
    var tMin = Infinity, tMax = -Infinity;
    (p.data || []).forEach(function(t) {
      if (t.x && t.x.length) { tMin = Math.min(tMin, t.x[0]); tMax = Math.max(tMax, t.x[t.x.length - 1]); }
    });
    if (!isFinite(tMin)) { tMin = 0; tMax = 1; }
    var LEVELS = [0.97, 0.82, 0.67, 0.52];
    var threshold = ((tMax - tMin) || 1.0) * 0.06;
    var lastT = {};
    var shapes = [], annotations = [];
    all.slice().sort(function(a, b) { return a[0] - b[0]; }).forEach(function(ev) {
      var t = ev[0], name = ev[1], color = ev[2], fontColor = ev[3], chosen = 0;
      for (var li = 0; li < LEVELS.length; li++) {
        if (t - (lastT[li] !== undefined ? lastT[li] : -1e18) >= threshold) { chosen = li; break; }
      }
      lastT[chosen] = t;
      // Single-file omits width to match the baked add_vline styling exactly.
      var lineSpec = { dash: 'dot', color: color };
      if (COMPARE_MODE) lineSpec.width = 1.5;
      shapes.push({ type: 'line', x0: t, x1: t, xref: 'x', yref: 'paper', y0: 0, y1: 1,
        line: lineSpec });
      annotations.push({ x: t, y: LEVELS[chosen], xref: 'x', yref: 'paper',
        text: String(name), showarrow: false, font: { size: 10, color: fontColor },
        xanchor: 'left', yanchor: 'top', textangle: rotate ? -90 : 0,
        bgcolor: 'rgba(255,255,255,0.72)', borderpad: 2 });
    });
    return { shapes: shapes, annotations: annotations };
  }

  // Apply the current event-source selection to a rendered regular plot by
  // rebuilding the event shapes/annotations from raw data (robust — never reuses
  // Plotly-mutated objects). Works identically in single-file and compare mode.
  function _applyPlotEvents(el, p, rotate) {
    if (!el || !el._fullLayout || !p) return;
    var ev = _plotEventLayout(p, rotate);
    Plotly.relayout(el, { shapes: ev.shapes, annotations: ev.annotations });
  }

  function _applyAllSourceVisibility() {
    if (!COMPARE_MODE) return;
    document.querySelectorAll('.plot-card:not(.hidden) .plot-div').forEach(function(el) {
      if (el._fullLayout) _applySourceVisibility(el, plotMap[el.id]);
    });
  }

  function _applyAllPlotEvents() {
    document.querySelectorAll('.plot-card:not(.hidden) .plot-div').forEach(function(el) {
      if (el._fullLayout) _applyPlotEvents(el, plotMap[el.id], true);
    });
    if (modalOverlay && modalOverlay.classList.contains('open') &&
        modalPlotEl && modalPlotEl._fullLayout) {
      var src = modalPlotEl._exportSource;
      if (src && src.type === 'regular') _applyPlotEvents(modalPlotEl, plotMap[src.plotId], false);
    }
  }

  // True if any of an overview card's source traces is currently checked.
  function _cardSrcOk(card, checkedSources) {
    if (!checkedSources) return true;
    var pd = card.querySelector('.plot-div');
    var p = pd ? plotMap[pd.id] : null;
    if (!p || !p.sources) return true;
    return p.sources.some(function(sid) { return checkedSources.has(sid); });
  }

  // Metric Group parent checkboxes: reflect the combined state of each group's
  // individual metric checkboxes (checked / unchecked / indeterminate).
  function _syncMetricGroupToggles() {
    var counts = {};
    document.querySelectorAll('input[data-cat="metric"]').forEach(function (cb) {
      var g = cb.dataset.group;
      var c = counts[g] || (counts[g] = { total: 0, on: 0 });
      c.total++;
      if (cb.checked) c.on++;
    });
    document.querySelectorAll('.metric-group-toggle').forEach(function (tog) {
      var c = counts[tog.dataset.group] || { total: 0, on: 0 };
      tog.checked = c.total > 0 && c.on === c.total;
      tog.indeterminate = c.on > 0 && c.on < c.total;
    });
  }

  // Device Rank parent checkboxes: reflect the combined state of each rank's
  // individual device checkboxes (checked / unchecked / indeterminate).
  function _syncDeviceRankToggles() {
    var counts = {};
    document.querySelectorAll('input[data-cat="device"]').forEach(function (cb) {
      var r = cb.dataset.rank;
      if (r === undefined) return;
      var c = counts[r] || (counts[r] = { total: 0, on: 0 });
      c.total++;
      if (cb.checked) c.on++;
    });
    document.querySelectorAll('.device-rank-toggle').forEach(function (tog) {
      var c = counts[tog.dataset.rank] || { total: 0, on: 0 };
      tog.checked = c.total > 0 && c.on === c.total;
      tog.indeterminate = c.on > 0 && c.on < c.total;
    });
  }

  function applyFilters() {
    _syncMetricGroupToggles();
    _syncDeviceRankToggles();
    var devices = getChecked('device');
    var metrics = getChecked('metric');
    var sources = COMPARE_MODE ? getChecked('source') : null;
    var anyVisible = false;

    var v = VIEWS[_activeViewIdx];
    if (v && v.custom) {
      var container = document.querySelector('.custom-view-container');
      if (container) {
        _customPlots.forEach(function(cp, i) {
          var card = container.querySelector('.custom-plot-card[data-custom-idx="' + i + '"]');
          if (!card) return;
          // Empty cards (still being built) are always shown.
          var show = cp.series.length === 0 || cp.series.some(function(s) {
            var p = plotMap[s.plotId];
            if (!p) return false;
            return devices.has(p.devkey) && metrics.has(p.metrickey);
          });
          card.classList.toggle('hidden', !show);
          if (show) anyVisible = true;
        });
      }
      document.getElementById('no-results').classList.toggle('visible', !anyVisible);
      return;
    }
    if (v && v.energy) {
      document.getElementById('no-results').classList.toggle('visible', false);
      return;
    }
    if (v && _isGroupedMode(v)) {
      document.querySelectorAll('.view-group-section .plot-card').forEach(function(card) {
        var inView = _metricMatches(card, v.include_metrics);
        var devOk  = devices.has(card.dataset.devkey);
        var show = inView && metrics.has(card.dataset.metrickey) && devOk && _cardSrcOk(card, sources);
        card.classList.toggle('hidden', !show);
        if (show) anyVisible = true;
      });
      document.querySelectorAll('.view-group-section').forEach(function(sec) {
        sec.style.display = sec.querySelectorAll('.plot-card:not(.hidden)').length > 0 ? '' : 'none';
      });
      document.getElementById('no-results').classList.toggle('visible', !anyVisible);
      return;
    }

    document.querySelectorAll('.sampler-section').forEach(function (section) {
      var devOk  = devices.has(section.dataset.devkey);
      var sectionVisible = false;

      section.querySelectorAll('.plot-card').forEach(function (card) {
        var inView = _metricMatches(card, v.include_metrics);
        var show = devOk && metrics.has(card.dataset.metrickey) && inView && _cardSrcOk(card, sources);
        card.classList.toggle('hidden', !show);
        if (show) { sectionVisible = true; anyVisible = true; }
      });

      // Sections with no plot cards (device info only) follow the device filter only.
      if (section.dataset.hasPlots === 'false' && devOk) {
        sectionVisible = true;
        anyVisible = true;
      }

      section.classList.toggle('hidden', !sectionVisible);
    });

    document.getElementById('no-results').classList.toggle('visible', !anyVisible);

    // Update per-source trace visibility on the currently-rendered plots.
    _applyAllSourceVisibility();

    // If the series picker is open, refresh its metric dropdown (the metric
    // filter constrains the selectable metrics) and device list so it reflects
    // the updated filters immediately.
    var openMetricSel = document.querySelector('.series-picker select');
    if (openMetricSel) {
      if (openMetricSel._refreshOptions) openMetricSel._refreshOptions();
      openMetricSel.dispatchEvent(new Event('change'));
    }
  }

  document.querySelectorAll('.filter-item input[type=checkbox]').forEach(function (cb) {
    if (cb.dataset.cat === 'eventsrc') {
      cb.addEventListener('change', _applyAllPlotEvents);
    } else {
      cb.addEventListener('change', applyFilters);
    }
  });
  document.querySelectorAll('.toggle-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var cat     = btn.dataset.cat;
      var checked = btn.dataset.action === 'all';
      document.querySelectorAll('input[data-cat="' + cat + '"]').forEach(function (cb) {
        cb.checked = checked;
      });
      if (cat === 'eventsrc') _applyAllPlotEvents(); else applyFilters();
    });
  });
  // Metric Group parent toggle: check/uncheck all of the group's metrics.
  document.querySelectorAll('.metric-group-toggle').forEach(function (tog) {
    // Don't let a click on the checkbox expand/collapse its <details>.
    tog.addEventListener('click', function (e) { e.stopPropagation(); });
    tog.addEventListener('change', function () {
      var g = tog.dataset.group, on = tog.checked;
      document.querySelectorAll('input[data-cat="metric"]').forEach(function (cb) {
        if (cb.dataset.group === g) cb.checked = on;
      });
      applyFilters();
    });
  });
  // Device Rank parent toggle: check/uncheck all devices belonging to that rank.
  document.querySelectorAll('.device-rank-toggle').forEach(function (tog) {
    // Don't let a click on the checkbox expand/collapse its <details>.
    tog.addEventListener('click', function (e) { e.stopPropagation(); });
    tog.addEventListener('change', function () {
      var r = tog.dataset.rank, on = tog.checked;
      document.querySelectorAll('input[data-cat="device"]').forEach(function (cb) {
        if (cb.dataset.rank === r) cb.checked = on;
      });
      applyFilters();
    });
  });

  var plotMap = {};
  PLOTS.forEach(function(p) { plotMap[p.id] = p; });

  renderPlots();
  _initSeriesCatalog();
  _syncMetricGroupToggles();
  _syncDeviceRankToggles();

  // ── Plot expand modal ────────────────────────────────────────────────────
  var modalOverlay = document.getElementById('plot-modal');
  var modalPlotEl  = document.getElementById('modal-plot');
  var modalTitleEl = document.getElementById('modal-title');

  var DEFAULT_PLOT_H = Math.round(window.innerHeight * 0.82);

  function openModal(arg) {
    var p = (typeof arg === 'string') ? plotMap[arg] : arg;
    if (!p) return;
    modalPlotEl._exportSource = (typeof arg === 'string')
      ? { type: 'regular', plotId: arg }
      : { type: 'custom', idx: arg._customIdx };
    modalTitleEl.textContent = p.label || '';
    Plotly.purge(modalPlotEl);
    // Show overlay before rendering so clientWidth is a real layout value.
    modalOverlay.classList.add('open');
    document.body.style.overflow = 'hidden';
    var h = DEFAULT_PLOT_H;
    modalPlotEl.style.height = h + 'px';
    var annotations = (p.layout.annotations || []).map(function(a) {
      return Object.assign({}, a, {textangle: 0});
    });
    // Compare overview plots carry no legend (for render parity with single
    // mode); show one in the expanded view, where its cost is irrelevant.
    var isCmpRegular = COMPARE_MODE && (typeof arg === 'string') && p.sources;
    var layout = Object.assign({}, p.layout, {
      annotations: annotations,
      autosize: false,
      width:  modalPlotEl.clientWidth,
      height: h,
      margin: { l: 60, r: 30, t: 45, b: isCmpRegular ? 80 : 60 },
      showlegend: isCmpRegular ? true : (p.layout.showlegend || false),
      legend: isCmpRegular
        ? { orientation: 'h', y: -0.12, x: 0, xanchor: 'left', font: { size: 11 } }
        : p.layout.legend,
    });
    Plotly.newPlot(modalPlotEl, p.data, layout, {
      responsive: false,
      displayModeBar: true,
      modeBarButtonsToRemove: ['select2d', 'lasso2d', 'autoScale2d', 'toImage'],
      modeBarButtonsToAdd: [_dlBtn],
      displaylogo: false,
    }).then(function() {
      // Regular plots: honor the current source filter + event-source selection.
      // Custom plots bake their own events into the layout above — leave as-is.
      var src = modalPlotEl._exportSource;
      if (src && src.type === 'regular') {
        var sp = plotMap[src.plotId];
        _applySourceVisibility(modalPlotEl, sp);
        _applyPlotEvents(modalPlotEl, sp, false);
      }
    });
  }

  function closeModal() {
    modalOverlay.classList.remove('open');
    document.body.style.overflow = '';
    Plotly.purge(modalPlotEl);
  }

  // Keep plot width correct when the browser window is resized.
  window.addEventListener('resize', function() {
    if (modalOverlay.classList.contains('open') && modalPlotEl.children.length) {
      Plotly.relayout(modalPlotEl, {width: modalPlotEl.clientWidth});
    }
  });

  document.querySelectorAll('.expand-btn').forEach(function(btn) {
    btn.addEventListener('click', function(e) {
      e.stopPropagation();
      openModal(btn.dataset.plotId);
    });
  });

  modalOverlay.addEventListener('click', function(e) {
    if (e.target === modalOverlay) closeModal();
  });

  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape' && modalOverlay.classList.contains('open')) closeModal();
  });

  if (VIEWS.length > 1) {
    document.querySelectorAll('.view-tab').forEach(function(btn, i) {
      btn.addEventListener('click', function() { applyView(i); });
    });
    applyView(0);
  }
})();
