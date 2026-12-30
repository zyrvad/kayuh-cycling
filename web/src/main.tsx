import { render } from "preact";
import { App } from "./App.tsx";
import { firstMapLoad } from "./map.ts";
import { startRideSync } from "./rideSave.ts";
import { onRouterProgress, routerReady } from "./routerClient.ts";
import { refreshPace, ridesChanged, showToast } from "./state.ts";
import { trackLaunch } from "./splash.ts";
import "./styles.css";

render(<App />, document.getElementById("app")!);

// Rides still waiting on this phone go to the server now, and again whenever the connection comes back.
startRideSync((sent) => {
  refreshPace();
  ridesChanged.value++;
  showToast(sent === 1 ? "Ride saved (private)" : `${sent} rides saved (private)`);
});

trackLaunch({
  graph: { onProgress: onRouterProgress, done: routerReady.then(() => undefined, () => undefined) },
  map: { done: firstMapLoad },
});
