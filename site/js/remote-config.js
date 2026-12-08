// Remote printing settings for everyone who opens the slicer.
// Nothing here is secret: the gateway address is public (sign-in protects it)
// and an Auth0 client ID is meant to be visible in the browser.

export const REMOTE = {
  // The print gateway's public address (Tailscale Funnel on the Pi),
  // e.g. 'https://printpi.tail1234.ts.net'. Empty = each person enters it.
  gatewayUrl: '',

  // Team sign-in, the same Auth0 tenant as the Parts Tracker and Inventory Tracker.
  // clientId comes from the "5572 Slicer" application in Auth0; until it is set,
  // only mentor tokens work.
  auth0: {
    domain: 'login.frc5572.org',
    clientId: '',
    audience: 'https://printers.frc5572.org',
  },
};
