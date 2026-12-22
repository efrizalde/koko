import { Redirect } from "expo-router";

// Preserve existing direct links without pushing a second pairing surface.
export default function ScanPairing() {
  return <Redirect href={{ pathname: "/connect", params: { scan: "1" } }} />;
}
