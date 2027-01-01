import { getSelection, subscribe } from "./selection.js";
import type { SelectedStop } from "./selection.js";
import type { Arrival, ArrivalsResponse } from "./types.js";

export type SelectedBusListener = (vehicle: string | null, previous: string | null) => void;

export interface ArrivalsView {
  /** Re-fetches arrivals for the currently selected stop and route (no-op when none selected). */
  refresh(): Promise<void>;
}

const clockFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Vancouver",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

const busListeners = new Set<SelectedBusListener>();
let selectedBus: string | null = null;

function setSelectedBus(next: string | null): void {
  if (next === selectedBus) return;
  const previous = selectedBus;
  selectedBus = next;
  for (const listener of [...busListeners]) listener(next, previous);
}

/** Vehicle id of the selected bus (matching VehicleProps.vehicle), or null when none. */
export function getSelectedBus(): string | null {
  return selectedBus;
}

/** Calls `listener` after every change (not right away). Returns a function that unsubscribes it. */
export function subscribeSelectedBus(listener: SelectedBusListener): () => void {
  busListeners.add(listener);
  return () => void busListeners.delete(listener);
}

function formatClock(unixSec: number): string {
  return clockFmt.format(new Date(unixSec * 1000)).replace(/\s?(AM|PM)$/i, (_, m: string) => ` ${m.toLowerCase()}`);
}

function formatEta(unixSec: number, nowMs: number): string {
  const diffSec = unixSec - nowMs / 1000;
  if (diffSec <= 30) return "Now";
  return `${Math.round(diffSec / 60)} min`;
}

type StatusTone = "ontime" | "late" | "verylate" | "early" | "none";

function delayStatus(delayMin: number | null): { text: string; tone: StatusTone } {
  if (delayMin === null) return { text: "Scheduled", tone: "none" };
  if (delayMin === 0) return { text: "On time", tone: "ontime" };
  if (delayMin > 0) {
    return {
      text: `${delayMin} min late`,
      tone: delayMin >= 10 ? "verylate" : "late",
    };
  }
  return { text: `${-delayMin} min early`, tone: "early" };
}

function pickSelectedBus(arrivals: Arrival[], current: string | null): string | null {
  if (current && arrivals.some((a) => a.vehicle === current)) return current;
  return arrivals.find((a) => a.vehicle !== null)?.vehicle ?? null;
}

function selectFollowing(arrivals: Arrival[], tracked: string | null): Arrival[] {
  const following = arrivals.slice(1, 3);
  if (!tracked || arrivals[0]?.vehicle === tracked) return following;
  if (following.some((a) => a.vehicle === tracked)) return following;
  const trackedArrival = arrivals.find((a) => a.vehicle === tracked);
  if (!trackedArrival) return following;
  return following.length > 0 ? [following[0], trackedArrival] : [trackedArrival];
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Renders live arrival estimates inside the stop panel's detail container without touching sibling nodes. */
export function createArrivalsView(detail: HTMLElement): ArrivalsView {
  const root = el("div", "arrivals");
  detail.append(root);

  let activeKey: string | null = null;
  let requestId = 0;
  let inflightKey: string | null = null;
  let controller: AbortController | null = null;
  let tickTimer: number | null = null;
  let currentArrivals: Arrival[] | null = null;
  let countdownNodes: Array<{ el: HTMLElement; time: number }> = [];

  function stopTimer(): void {
    if (tickTimer !== null) {
      window.clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function startTimer(): void {
    if (tickTimer !== null) return;
    tickTimer = window.setInterval(() => {
      if (!countdownNodes.length) return;
      const nowMs = Date.now();
      for (const item of countdownNodes) {
        const next = formatEta(item.time, nowMs);
        if (item.el.textContent !== next) item.el.textContent = next;
      }
    }, 1000);
  }

  function renderLoading(): void {
    countdownNodes = [];
    const skel = el("div", "arrivals-skeleton");
    skel.setAttribute("aria-label", "Loading arrival estimates");
    const row1 = el("div", "arrivals-skel-row");
    row1.append(el("span", "arrivals-skel-eta"), el("span", "arrivals-skel-meta"));
    const row2 = el("div", "arrivals-skel-line");
    const row3 = el("div", "arrivals-skel-line arrivals-skel-short");
    skel.append(row1, row2, row3);
    root.replaceChildren(skel);
  }

  function renderEmpty(stop: SelectedStop, route: string): void {
    countdownNodes = [];
    const box = el("div", "arrivals-state");
    box.append(el("div", "arrivals-state-title", `No live estimate for route ${route}`));
    const note = stop.code
      ? "No buses with live predictions are due here right now."
      : "No upcoming live predictions are available at this stop.";
    box.append(el("div", "arrivals-state-note", note));
    root.replaceChildren(box);
  }

  function renderError(stop: SelectedStop, route: string): void {
    countdownNodes = [];
    const box = el("div", "arrivals-state");
    box.append(el("div", "arrivals-state-title", "Live estimates unavailable"));
    const row = el("div", "arrivals-error-row");
    row.append(el("span", "arrivals-state-note", "Could not load arrival times."));
    const retry = el("button", "arrivals-retry", "Retry");
    retry.type = "button";
    retry.addEventListener("click", () => {
      void fetchArrivals(stop, route, true);
    });
    row.append(retry);
    box.append(row);
    root.replaceChildren(box);
  }

  function renderArrivals(arrivals: Arrival[], stop: SelectedStop, route: string, refreshError: boolean): void {
    if (!arrivals.length) {
      renderEmpty(stop, route);
      return;
    }

    const nowMs = Date.now();
    const nodes: Array<{ el: HTMLElement; time: number }> = [];
    const first = arrivals[0];
    const headlineIsSelected = first.vehicle !== null && first.vehicle === selectedBus;

    const head = el("div", "arrivals-next");
    const primary = el("div", "arrivals-primary");

    const etaEl = el("span", "arrivals-eta", formatEta(first.time, nowMs));
    nodes.push({ el: etaEl, time: first.time });

    const clockEl = el("span", "arrivals-clock", formatClock(first.time));
    const status = delayStatus(first.delayMin);
    const statusEl = el("span", `arrivals-status arrivals-status-${status.tone}`, status.text);

    primary.append(etaEl, clockEl, statusEl);
    head.append(primary);

    const sub = el("div", "arrivals-sub");
    if (first.headsign) {
      sub.append(el("span", "arrivals-headsign", first.headsign));
    }
    if (first.vehicle) {
      sub.append(el("span", "arrivals-bus", `Bus ${first.vehicle}`));
    } else {
      sub.append(el("span", "arrivals-bus arrivals-bus-none", "No live bus yet"));
    }
    head.append(sub);

    const children: HTMLElement[] = [head];

    const following = selectFollowing(arrivals, selectedBus);
    if (following.length) {
      const more = el("div", "arrivals-more");
      more.append(el("div", "arrivals-more-label", "Next"));
      const list = el("ul", "arrivals-list");
      for (const item of following) {
        const isTracked = !headlineIsSelected && item.vehicle !== null && item.vehicle === selectedBus;
        const li = el("li", isTracked ? "arrivals-row arrivals-row-selected" : "arrivals-row");

        const itemEta = el("span", "arrivals-row-eta", formatEta(item.time, nowMs));
        nodes.push({ el: itemEta, time: item.time });
        const itemClock = el("span", "arrivals-row-clock", formatClock(item.time));
        const itemStatus = delayStatus(item.delayMin);
        const itemStatusEl = el("span", `arrivals-row-status arrivals-text-${itemStatus.tone}`, itemStatus.text);

        li.append(itemEta, itemClock, itemStatusEl);

        if (isTracked) {
          const tagLabel = first.vehicle === null ? `Next live: Bus ${item.vehicle}` : `Selected: Bus ${item.vehicle}`;
          li.append(el("span", "arrivals-row-tag", tagLabel));
        } else if (item.vehicle && !headlineIsSelected) {
          li.append(el("span", "arrivals-row-bus", `Bus ${item.vehicle}`));
        }
        list.append(li);
      }
      more.append(list);
      children.push(more);
    }

    if (refreshError) {
      children.push(el("div", "arrivals-stale", "Unable to refresh, retrying"));
    }

    countdownNodes = nodes;
    root.replaceChildren(...children);
  }

  async function fetchArrivals(stop: SelectedStop, route: string, showLoading: boolean): Promise<void> {
    const key = `${stop.id}\0${route}`;
    if (!showLoading && inflightKey === key) return;

    controller?.abort();
    const ac = new AbortController();
    controller = ac;
    inflightKey = key;
    const req = ++requestId;

    if (showLoading) renderLoading();

    try {
      const params = new URLSearchParams({ stop: stop.id, route });
      const res = await fetch(`/api/arrivals?${params}`, { signal: ac.signal });
      if (!res.ok) throw new Error(String(res.status));
      const data: ArrivalsResponse = await res.json();

      if (req !== requestId || ac.signal.aborted) return;
      const sel = getSelection();
      if (sel.stop?.id !== stop.id || sel.route !== route) return;

      const list = Array.isArray(data.arrivals) ? data.arrivals : [];
      currentArrivals = list;
      setSelectedBus(pickSelectedBus(list, selectedBus));
      renderArrivals(list, stop, route, false);
      startTimer();
    } catch (err) {
      if (ac.signal.aborted || req !== requestId) return;
      const sel = getSelection();
      if (sel.stop?.id !== stop.id || sel.route !== route) return;

      if (currentArrivals !== null) {
        renderArrivals(currentArrivals, stop, route, true);
      } else {
        setSelectedBus(null);
        renderError(stop, route);
      }
    } finally {
      if (controller === ac) {
        controller = null;
        inflightKey = null;
      }
    }
  }

  function handleSelection(stop: SelectedStop | null, route: string | null): void {
    const key = stop && route ? `${stop.id}\0${route}` : null;
    if (key === activeKey) return;
    activeKey = key;
    requestId++;
    controller?.abort();
    controller = null;
    inflightKey = null;
    currentArrivals = null;
    countdownNodes = [];
    setSelectedBus(null);

    if (!stop || !route) {
      stopTimer();
      root.replaceChildren();
      return;
    }

    stopTimer();
    void fetchArrivals(stop, route, true);
  }

  subscribe(({ stop, route }) => handleSelection(stop, route));

  const initial = getSelection();
  if (initial.stop && initial.route) {
    handleSelection(initial.stop, initial.route);
  }

  return {
    async refresh(): Promise<void> {
      const { stop, route } = getSelection();
      if (!stop || !route) return;
      await fetchArrivals(stop, route, currentArrivals === null);
    },
  };
}
