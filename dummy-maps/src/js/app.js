/* WebMapBuilder viewer. Everything it shows comes from src/config.json. */
(function () {
  "use strict";

  const BUILD = document.currentScript.dataset.build;
  const MAX_CACHED_TILES = 600;
  const PRELOAD_BYTES = 4e6; // most to download ahead for the other dates, each time the view changes

  const OSM = {
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    options: {
      maxNativeZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    },
  };
  const BASEMAPS = {
    "osm": { name: "Streets", ...OSM },
    "osm-grey": { name: "Grey", url: OSM.url, options: { ...OSM.options, className: "basemap-grey" } },
    "satellite": {
      name: "Satellite",
      url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      options: { maxNativeZoom: 18, attribution: "Imagery &copy; Esri, Maxar, Earthstar Geographics" },
    },
  };

  /* Reads parts of a file. Simple servers such as "python -m http.server" ignore
     Range requests and send everything; then the whole file is kept and cut up here. */
  class FileSource {
    constructor(url) {
      this.url = url;
      this.partial = new pmtiles.FetchSource(url);
      this.tested = false;
      this.whole = null;
      this.received = 0; // bytes downloaded so far
    }

    getKey() { return this.url; }

    async getBytes(offset, length, signal, etag) {
      if (!this.whole && !this.tested) {
        const response = await fetch(this.url, {
          cache: "no-store",
          headers: { Range: `bytes=${offset}-${offset + length - 1}` },
        });
        this.tested = true;
        if (response.status === 200) {
          this.whole = response.arrayBuffer();
          this.received += (await this.whole).byteLength;
        }
        else if (response.status !== 206) throw new Error(`the server answered ${response.status}`);
        else {
          const tag = response.headers.get("ETag");
          this.received += length;
          return { data: await response.arrayBuffer(), etag: tag && !tag.startsWith("W/") ? tag : undefined };
        }
      }
      if (this.whole) return { data: (await this.whole).slice(offset, offset + length) };
      const part = await this.partial.getBytes(offset, length, signal, etag);
      this.received += part.data.byteLength;
      return part;
    }
  }

  /* Raster tiles from one .pmtiles file. Recent tiles stay in memory so that
     switching back and forth between dates is instant. */
  const PMTilesLayer = L.GridLayer.extend({
    initialize(url, options) {
      this._file = new FileSource(url);
      this._source = new pmtiles.PMTiles(this._file);
      this._cache = new Map();
      L.GridLayer.prototype.initialize.call(this, options);
      this.on("tileunload", (e) => e.tile.abort && e.tile.abort.abort());
    },

    async _blob({ x, y, z }, signal) {
      const key = `${z}/${x}/${y}`;
      if (this._cache.has(key)) {
        const blob = this._cache.get(key);
        this._cache.delete(key);
        this._cache.set(key, blob);
        return blob;
      }
      const found = await this._source.getZxy(z, x, y, signal);
      const blob = found ? new Blob([found.data], { type: this.options.tileType }) : null;
      this._cache.set(key, blob);
      if (this._cache.size > MAX_CACHED_TILES) this._cache.delete(this._cache.keys().next().value);
      return blob;
    },

    /* For the layer as a whole. Leaflet's own version fades every tile in again. */
    setOpacity(opacity) {
      this.options.opacity = opacity;
      if (this._container) L.DomUtil.setOpacity(this._container, opacity);
      return this;
    },

    /* Fetch the tiles that `shown` has on screen, so that changing to this layer
       needs no download. Returns the number of bytes this took. */
    async preload(shown, signal) {
      if (Math.min(shown._tileZoom, this.options.maxNativeZoom) !== shown._tileZoom) return 0;
      const before = this._file.received;
      const wanted = Object.values(shown._tiles).filter((tile) => tile.current);
      await Promise.all(wanted.map((tile) => this._blob(tile.coords, signal)));
      return this._file.received - before;
    },

    /* Colour [r, g, b, a] at a place, from the most detailed tile, or null where the layer is empty. */
    async colorAt(latlng) {
      const z = this.options.maxNativeZoom;
      if (!L.latLngBounds(this.options.bounds).contains(latlng)) return null;
      // clicks fall exactly on pixel corners, so without the nudge rounding could pick the pixel before
      const point = L.CRS.EPSG3857.latLngToPoint(latlng, z).add([1e-6, 1e-6]).floor();
      const tile = point.divideBy(256).floor();
      const blob = await this._blob({ x: tile.x, y: tile.y, z });
      if (!blob) return null;
      const image = await createImageBitmap(blob);
      const context = Object.assign(document.createElement("canvas"), { width: 1, height: 1 })
        .getContext("2d", { willReadFrequently: true });
      context.drawImage(image, tile.x * 256 - point.x, tile.y * 256 - point.y);
      image.close();
      const color = context.getImageData(0, 0, 1, 1).data;
      return color[3] ? [...color] : null;
    },

    createTile(coords, done) {
      const img = document.createElement("img");
      img.alt = "";
      img.decoding = "sync"; // drawn at once when the date changes, not a moment later
      img.abort = new AbortController();
      this._blob(coords, img.abort.signal).then((blob) => {
        if (!blob) return done(null, img);
        const url = URL.createObjectURL(blob);
        img.onload = () => { URL.revokeObjectURL(url); done(null, img); };
        img.onerror = () => { URL.revokeObjectURL(url); done(new Error("Unreadable tile"), img); };
        img.src = url;
      }).catch((error) => {
        if (error.name === "AbortError") return;
        done(error, img);
        this.fire("sourceerror", { error });
      });
      return img;
    },
  });

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function showMessage(text) {
    const box = document.getElementById("message");
    box.textContent = text;
    box.hidden = false;
  }

  const panel = document.getElementById("panel");
  const legendBox = document.getElementById("legend");
  const narrow = window.matchMedia("(max-width: 640px)");

  /* Zoom so the whole map is visible beside the legend (on phones: above the panel). */
  function viewOptions() {
    const gap = 16;
    if (narrow.matches) return { paddingTopLeft: [gap, gap], paddingBottomRight: [gap, panel.offsetHeight + gap] };
    const roomy = document.getElementById("map").offsetWidth - legendBox.offsetWidth > 480;
    const left = roomy && !legendBox.hidden && !legendBox.classList.contains("collapsed") ? legendBox.offsetWidth + 12 : 0;
    return { paddingTopLeft: [left + gap, gap], paddingBottomRight: [gap, gap] };
  }

  /* Header button that folds a box away. */
  function makeFoldable(box, collapsed) {
    const button = box.querySelector(".fold");
    const set = (value) => {
      box.classList.toggle("collapsed", value);
      button.textContent = value ? "Show" : "Hide";
      button.setAttribute("aria-expanded", String(!value));
    };
    button.addEventListener("click", () => set(!box.classList.contains("collapsed")));
    set(collapsed);
  }

  /* Room the longest label needs on a button, with its padding and border. */
  function labelWidth(labels) {
    const context = document.createElement("canvas").getContext("2d");
    context.font = getComputedStyle(document.body).font;
    return Math.ceil(Math.max(...labels.map((label) => context.measureText(label).width))) + 12;
  }

  /* A row of buttons of which one is on. */
  function choice(name, title, labels, selected, onChange) {
    const group = element("fieldset", "choice");
    group.setAttribute("aria-label", title);
    group.style.setProperty("--label-width", `${labelWidth(labels)}px`);
    labels.forEach((text, i) => {
      const label = element("label");
      const input = element("input");
      Object.assign(input, { type: "radio", name, checked: i === selected });
      input.addEventListener("change", () => onChange(i));
      label.append(input, element("span", "", text));
      group.append(label);
    });
    return group;
  }

  function buildLegend(legend) {
    if (legend.type === "classes") {
      const list = element("ul", "legend");
      for (const item of legend.items) {
        const row = element("li");
        const swatch = element("span", "swatch");
        swatch.style.background = item.color;
        row.append(swatch, element("span", "", item.label));
        list.append(row);
      }
      return [list];
    }
    if (legend.type === "ramp") {
      const bar = element("div", "ramp");
      bar.style.background = `linear-gradient(to right, ${legend.stops.map((s) => `${s.color} ${s.at}%`).join(", ")})`;
      const ends = element("div", "ramp-ends");
      ends.append(element("span", "", legend.min), element("span", "", legend.max));
      return [bar, ends];
    }
    return [];
  }

  /* [r, g, b] of a legend colour, which is #rrggbb or rgba(...). */
  function parseColor(css) {
    const parts = css[0] === "#" ? css.match(/[0-9a-f]{2}/gi).map((hex) => parseInt(hex, 16)) : css.match(/[\d.]+/g).map(Number);
    return parts.slice(0, 3);
  }

  const distance = (a, b) => a.reduce((sum, v, i) => sum + (v - b[i]) ** 2, 0);

  /* The value at a share t (0 to 1) of a scale. Colours have 256 steps, so more digits would mean nothing. */
  function scaleValue(t, { low, high, open }) {
    const digits = Math.min(Math.max(Math.ceil(-Math.log10((high - low) / 255 || 1)), 0), 20);
    const text = String(Number((low + t * (high - low)).toFixed(digits)));
    if (open && t <= 0) return `≤ ${text}`;
    return open && t >= 1 ? `≥ ${text}` : text;
  }

  /* Tiles hold colours, not data, so the pixel value comes from finding the colour in the legend:
     the value itself for classes, an approximate one for ramps and images. */
  function identify(legend, color) {
    const rgb = color.slice(0, 3);
    if (legend.type === "classes") {
      const far = legend.items.map((item) => distance(rgb, parseColor(item.color)));
      const found = legend.items.filter((_, i) => far[i] === Math.min(...far)); // several if they share a colour
      const both = (key) => [...new Set(found.map((item) => item[key]))].join(" or ");
      return { value: both("value"), legend: buildLegend({ type: "classes", items: [{ color: found[0].color, label: both("label") }] }) };
    }
    if (legend.type === "ramp") {
      const stops = legend.stops.map((stop) => ({ at: stop.at, color: parseColor(stop.color) }));
      let best = { far: Infinity, at: 0 };
      stops.forEach((b, i) => {
        const a = stops[Math.max(i - 1, 0)];
        const length = distance(a.color, b.color);
        const along = length ? rgb.reduce((sum, v, k) => sum + (v - a.color[k]) * (b.color[k] - a.color[k]), 0) / length : 0;
        const t = Math.min(Math.max(along, 0), 1);
        const far = distance(rgb, a.color.map((v, k) => v + t * (b.color[k] - v)));
        if (far < best.far) best = { far, at: a.at + t * (b.at - a.at) };
      });
      const [bar, ends] = buildLegend(legend);
      const mark = element("span", "ramp-mark");
      mark.style.left = `${best.at}%`;
      bar.append(mark);
      const value = scaleValue(best.at / 100, legend.scale);
      return { value: /[≤≥]/.test(value) ? value : `about ${value}`, legend: [bar, ends] };
    }
    return { value: `about ${rgb.map((v, i) => scaleValue(v / 255, legend.scales[i])).join(", ")}`, legend: [] };
  }

  /* The pin a click leaves on the map, with a box about that place. */
  class Pin {
    constructor(map, candidates) {
      this.map = map;
      this.candidates = candidates; // returns the maps to look at, first choice first
      this.title = element("h2");
      this.rows = element("dl", "place");
      const row = (name) => {
        const box = element("div");
        const value = element("dd");
        box.append(element("dt", "", name), value);
        this.rows.append(box);
        return value;
      };
      [this.value, this.legend, this.coordinate] = ["Pixel value", "Legend", "Coordinate"].map(row);
      const content = element("div");
      content.append(this.title, this.rows);
      this.popup = L.popup({ minWidth: 220, maxWidth: 220, autoClose: false, closeOnClick: false }).setContent(content);
      this.marker = L.marker([0, 0], { interactive: false, keyboard: false, alt: "Chosen place" }).bindPopup(this.popup);
      this.marker.on("popupclose", () => this.marker.remove());
      map.on("click", ({ latlng }) => this.place(latlng));
    }

    async place(latlng) {
      const { lat, lng } = latlng.wrap();
      this.coordinate.textContent = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
      const [first] = this.candidates();
      this.fill(first ? first.title() : "", "…", ["…"]);
      const { paddingTopLeft: [left, top], paddingBottomRight } = viewOptions();
      const folded = narrow.matches && !legendBox.hidden && legendBox.classList.contains("collapsed");
      Object.assign(this.popup.options, { // keep the box clear of the legend, which is at the top on phones
        autoPanPaddingTopLeft: [left, folded ? legendBox.offsetTop + legendBox.offsetHeight + 8 : top],
        autoPanPaddingBottomRight: paddingBottomRight,
      });
      this.marker.setLatLng(latlng).addTo(this.map).openPopup();
      if (await this.refresh()) this.popup.update(); // a long class name can make the box higher
    }

    /* Read the pinned place again, as after a change of date. Returns whether this is still the latest request. */
    async refresh() {
      if (!this.map.hasLayer(this.marker)) return false;
      const request = this.request = {};
      const latlng = this.marker.getLatLng();
      const items = this.candidates();
      let result;
      try {
        result = { item: items[0], value: "No data", legend: [] };
        for (const item of items) {
          const color = await item.layers[item.index].colorAt(latlng);
          if (request !== this.request) return false;
          if (color) { result = { item, ...identify(item.config.legend, color) }; break; }
        }
      } catch (error) {
        if (request !== this.request) return false;
        console.error(error);
        result = { item: items[0], value: "Could not be loaded", legend: [] };
      }
      this.fill(result.item ? result.item.title() : "", result.value, result.legend);
      return true;
    }

    fill(title, value, legend) {
      this.title.textContent = title;
      this.value.textContent = value;
      this.legend.replaceChildren(...legend);
      this.legend.parentElement.hidden = !legend.length;
    }
  }

  /* One map of the project: its time layers, its place in the panel and its state. */
  class MapItem {
    constructor(map, config, app) {
      this.map = map;
      this.config = config;
      this.app = app;
      this.opacity = config.opacity;
      this.visible = true;
      this.zIndex = 1;
      this.index = config.layers.length - 1;
      this.layers = config.layers.map((layer) => new PMTilesLayer(`src/${layer.file}?v=${layer.key}`, {
        bounds: layer.bounds,
        maxNativeZoom: layer.maxZoom,
        maxZoom: map.getMaxZoom(),
        tileType: config.tileType,
        className: config.pixelated ? "pixelated" : "",
        noWrap: true,
      }).on("load", () => this.preload()).on("sourceerror", ({ error }) => {
        console.error(layer.file, error);
        showMessage(`Could not load "${[config.name, layer.label].join(" ").trim()}" from src/${layer.file} (${error.message}).`);
      }));
      this.render();
      this.show(this.index);
    }

    /* Name and, in a time series, the date shown. */
    title() {
      const { name, layers } = this.config;
      return layers.length > 1 ? `${name}, ${layers[this.index].label}` : name;
    }

    /* Bring a date up. The old one stays until the new one has loaded, so nothing flickers. */
    show(index) {
      this.index = index;
      const next = this.layers[index];
      const finish = () => {
        if (this.layers[this.index] !== next || !this.visible) return;
        next.setOpacity(this.opacity);
        this.layers.forEach((layer) => layer !== next && layer.remove());
      };
      if (!this.visible) return;
      this.app.updatePin();
      if (next.onReady) next.off("load", next.onReady);
      next.onReady = finish;
      if (this.map.hasLayer(next)) return finish();
      next.setOpacity(this.layers.some((layer) => this.map.hasLayer(layer)) ? 0 : this.opacity);
      next.setZIndex(this.zIndex);
      next.once("load", finish);
      if (this.preloading) this.preloading.abort(); // the chosen date goes first
      next.addTo(this.map);
      if (!next.isLoading()) finish(); // nothing of it is in view
    }

    /* Once the shown date is complete, load the same view of the others, nearest dates first. */
    async preload() {
      if (this.preloading) this.preloading.abort();
      const shown = this.layers[this.index];
      const saving = navigator.connection && navigator.connection.saveData;
      if (!this.active || !this.visible || saving || !this.map.hasLayer(shown) || shown.isLoading()) return;
      const { signal } = this.preloading = new AbortController();
      const distance = (layer) => Math.abs(this.layers.indexOf(layer) - this.index);
      const others = this.layers.filter((layer) => layer !== shown).sort((a, b) => distance(a) - distance(b));
      let bytes = 0;
      try {
        for (const layer of others) {
          if (signal.aborted || bytes > PRELOAD_BYTES) return;
          bytes += await layer.preload(shown, signal);
        }
      } catch (error) {
        if (!signal.aborted) console.warn("Loading ahead stopped", error); // reported if the date is chosen
      }
    }

    setVisible(visible) {
      this.visible = visible;
      this.app.updateLegend();
      if (visible) return this.show(this.index);
      if (this.preloading) this.preloading.abort();
      this.layers.forEach((layer) => layer.remove());
    }

    setOpacity(opacity) {
      this.opacity = opacity;
      const current = this.layers[this.index];
      if (this.map.hasLayer(current)) current.setOpacity(opacity);
    }

    setActive(active) {
      this.active = active;
      this.preload();
      this.zIndex = active ? 10 : 1;
      this.layers.forEach((layer) => layer.setZIndex(this.zIndex));
      if (this.button) this.button.setAttribute("aria-pressed", String(active));
      this.details.hidden = !active;
    }

    render() {
      const { config } = this;
      const root = element("section", "map-item");
      const row = element("div", "map-row");
      if (this.app.several) {
        const toggle = element("input");
        toggle.type = "checkbox";
        toggle.checked = true;
        toggle.setAttribute("aria-label", `Show ${config.name}`);
        toggle.title = "Show or hide";
        toggle.addEventListener("change", () => this.setVisible(toggle.checked));
        this.button = element("button", "map-name", config.name);
        this.button.type = "button";
        this.button.title = "Zoom to this map";
        this.button.addEventListener("click", () => {
          if (!this.visible) { toggle.checked = true; this.setVisible(true); }
          this.app.activate(this, true);
        });
        row.append(toggle, this.button);
      } else {
        const zoom = element("button", "link-button", "Zoom to map");
        zoom.type = "button";
        zoom.addEventListener("click", () => this.app.activate(this, true));
        row.append(element("h2", "", config.name), zoom);
      }

      this.details = element("div");
      if (config.layers.length > 1) {
        this.details.append(choice(`date-${config.id}`, `Date shown for ${config.name}`,
          config.layers.map((layer) => layer.label), this.index, (i) => this.show(i)));
      }
      const opacity = element("label", "opacity", "Opacity");
      const slider = element("input");
      Object.assign(slider, { type: "range", min: 0, max: 100, value: Math.round(this.opacity * 100) });
      slider.addEventListener("input", () => this.setOpacity(slider.value / 100));
      opacity.append(slider);
      this.details.append(opacity);
      root.append(row, this.details);
      document.getElementById("maps").append(root);
    }
  }

  /* The first basemap is on at the start; the others and "None" are one click away. */
  function addBasemaps(map, ids) {
    const found = ids.filter((id) => BASEMAPS[id]);
    if (!found.length) return;
    const layers = found.map((id) => L.tileLayer(BASEMAPS[id].url, { ...BASEMAPS[id].options, maxZoom: map.getMaxZoom(), zIndex: 0 }));
    layers[0].addTo(map);
    const section = element("section", "map-item");
    section.append(element("h2", "", "Basemap"), choice("basemap", "Basemap",
      [...found.map((id) => BASEMAPS[id].name), "None"], 0, (chosen) => {
        layers.forEach((layer, i) => (i === chosen ? layer.addTo(map) : layer.remove()));
      }));
    document.getElementById("basemaps").append(section);
  }

  function start(config) {
    const deepest = Math.max(...config.maps.flatMap((m) => m.layers.map((l) => l.maxZoom)));
    const map = L.map("map", {
      zoomControl: false,
      fadeAnimation: false, // a fade would show the bare basemap at every change of date
      maxZoom: Math.max(18, deepest + 2), minZoom: 1,
    });
    /* The legend is at the top left on phones, so the zoom buttons go right there. */
    const zoomCorner = () => (narrow.matches ? "topright" : "topleft");
    const zoom = L.control.zoom({ position: zoomCorner() }).addTo(map);
    narrow.addEventListener("change", () => zoom.setPosition(zoomCorner()));
    L.control.scale({ position: "bottomleft", imperial: false }).addTo(map);
    addBasemaps(map, config.basemaps);

    /* A click asks the map in use first, then the others that are shown, topmost first. */
    const pin = new Pin(map, () => [active, ...items.filter((item) => item !== active).reverse()].filter((item) => item.visible));

    if (config.legendWidth) legendBox.style.setProperty("--legend-width", `${config.legendWidth}px`);

    let active = null;
    const app = {
      several: config.maps.length > 1,
      updateLegend() {
        if (!active) return;
        const content = active.visible ? buildLegend(active.config.legend) : [];
        legendBox.hidden = !content.length;
        document.getElementById("legend-title").textContent = app.several ? active.config.name : "Legend";
        document.getElementById("legend-body").replaceChildren(...content);
        pin.refresh();
      },
      updatePin() { pin.refresh(); },
      activate(item, animate) {
        active = item;
        items.forEach((other) => other.setActive(other === item));
        app.updateLegend();
        const options = viewOptions();
        if (animate) map.flyToBounds(item.config.bounds, { ...options, duration: 1.2 });
        else map.fitBounds(item.config.bounds, { ...options, animate: false });
      },
    };
    map.setView([0, 0], 1);
    const items = config.maps.map((m) => new MapItem(map, m, app));
    makeFoldable(panel, false);
    makeFoldable(legendBox, narrow.matches);
    app.activate(items[0], false);

    /* On phones the panel sits at the bottom: keep the scale and credits above it. */
    new ResizeObserver(() => {
      document.body.style.setProperty("--panel-height", `${panel.offsetHeight}px`);
    }).observe(panel);

    /* Hiding the panel gives its space to the map. */
    new ResizeObserver(() => map.invalidateSize({ animate: false })).observe(map.getContainer());
  }

  if (location.protocol === "file:") {
    showMessage("Browsers cannot load map data from a double-clicked file. Use Preview in WebMapBuilder, or publish the folder to GitHub Pages.");
    return;
  }
  fetch(`src/config.json?v=${BUILD}`)
    .then((response) => {
      if (!response.ok) throw new Error(`config.json: ${response.status}`);
      return response.json();
    })
    .then(start)
    .catch((error) => {
      console.error(error);
      showMessage("The map could not start. Check that the src folder was uploaded next to index.html.");
    });
})();
