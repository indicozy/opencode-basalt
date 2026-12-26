import { inventory, NAME, ORIGIN, PROVIDER_ID } from "./basalt.ts";
import { createLocalProvider } from "./local.ts";

export default createLocalProvider({
  id: "opencode-basalt.provider.basalt",
  providerID: PROVIDER_ID,
  name: NAME,
  origin: ORIGIN,
  inventory,
});
