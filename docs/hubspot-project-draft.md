# HubSpot project app — user reports build #1 deployed, not installed

HubSpot's current developer platform uses a project-based OAuth app. Justin reports that CLI sign-in, upload and deployment of build #1 succeeded; the app is private, OAuth and user-level, with zero installs. The official npm package @hubspot/cli 8.21.0 was installed locally in ~/.local/scout-hubspot-cli with lifecycle scripts disabled. HubSpot's user-level app documentation specifies platform `2026.09` and CLI `8.15.0` or later. No credentials were read or copied during this local review.

The local candidate project under hubspot-project is a minimal, hand-authored draft. Justin reports HubSpot accepted and deployed the corrected build. Its settings are:

```json
{
  "name": "scout-hubspot",
  "srcDir": "src",
  "platformVersion": "2026.09"
}
```

The local `src/app/app-hsmeta.json` contains:

```json
{
  "uid": "scout_hubspot",
  "type": "app",
  "config": {
    "name": "Scout Systems",
    "description": "Read HubSpot contacts, owners and meeting statuses in Scout.",
    "distribution": "private",
    "isUserLevel": true,
    "auth": {
      "type": "oauth",
      "redirectUrls": ["https://www.scoutsystems.io/hubspot/callback"],
      "requiredScopes": ["crm.objects.contacts.read", "crm.objects.owners.read"],
      "optionalScopes": [],
      "conditionallyRequiredScopes": []
    },
    "permittedUrls": {"fetch": [], "iframe": [], "img": []}
  }
}
```

This was hand-authored rather than CLI-generated. HubSpot's Auth page also reports `oauth` as a required scope; Scout includes it in its authorization request alongside the two CRM read scopes. Private OAuth distribution is an allowlisted pilot and has HubSpot's account limit; marketplace distribution is a later decision. Verify the canonical production origin and actual API/association access during the pilot. HubSpot says account-level apps cannot currently be migrated to user-level.

**Release blocker:** The local closer flow uses their own user-level token and refreshes it, but real user-level permissions, introspection and refresh behavior have not been verified. Keep the gate closed until pilot checks are complete. HubSpot supports the 2026-09 owners list and reading associations on a record; the closer uses the paginated owners list and a single meeting detail request per meeting, never bulk association operations.

After the Scout release prerequisites and separate action-time authorization, an authorized HubSpot administrator must approve/install the app and pilot closers must authorize individually. The app component's Auth tab supplies a client ID and secret for server-only Railway configuration. Never paste credentials into chat or commit them.

Sources: https://developers.hubspot.com/docs/apps/developer-platform/build-apps/create-an-app ; https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/user-level-apps ; https://developers.hubspot.com/docs/developer-tooling/local-development/hubspot-cli/install-the-cli
