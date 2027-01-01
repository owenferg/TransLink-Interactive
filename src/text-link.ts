import { subscribe } from "./selection.js";

/** TransLink's Next Bus number. It replies with the next two departures of a route at a stop. */
const NEXT_BUS_NUMBER = "33333";

/** What to send: the number on the stop's sign, a space, and the route without zero-padding, like "60980 99". */
export function nextBusMessage(stopCode: string, route: string): string {
  return `${stopCode} ${route}`;
}

/** Opens the messages app with the text ready to send. iOS expects "&body=" and Android "?body=", so "?&body=" suits both. */
export function nextBusUri(stopCode: string, route: string): string {
  return `sms:${NEXT_BUS_NUMBER}?&body=${encodeURIComponent(nextBusMessage(stopCode, route))}`;
}

/** Adds a link that texts TransLink for the selected route at the selected stop. */
export function createTextLink(detail: HTMLElement): void {
  const link = document.createElement("a");
  link.className = "text-link";
  link.hidden = true;
  link.innerHTML = `
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path fill="currentColor" d="M4 3h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H8l-4.3 3.6A1 1 0 0 1 2 20.8V5a2 2 0 0 1 2-2zm3 6.3v2.4h2.4V9.3zm3.800 0v2.4h2.4V9.3zm3.800 0v2.4H17V9.3z"/>
    </svg>
    <span>
      <span class="text-link-message">Text <strong></strong> to ${NEXT_BUS_NUMBER}</span>
      <span class="text-link-note">TransLink’s estimate · msg rates may apply</span>
    </span>`;
  const message = link.querySelector("strong")!;
  detail.append(link);

  subscribe(({ stop, route }) => {
    link.hidden = !stop?.code || route === null;
    if (!stop?.code || route === null) return;
    link.href = nextBusUri(stop.code, route);
    message.textContent = nextBusMessage(stop.code, route);
  });
}
