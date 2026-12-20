# HubSpot project app — configuration draft, not created or uploaded

HubSpot's current developer platform uses a project-based OAuth app. Justin reports that the Scout Systems HubSpot Development account now exists. The official npm package @hubspot/cli 8.21.0 was installed locally in ~/.local/scout-hubspot-cli with lifecycle scripts disabled; it has not been authenticated. No HubSpot app or credentials were created. HubSpot's user-level app documentation specifies platform `2026.09` and CLI `8.15.0` or later; its CLI installation guide currently recommends `8.19.0`. Authentication and upload require separate authorization.

The local candidate project under hubspot-project is a minimal, hand-authored draft and has not been uploaded or validated by HubSpot. Its intended settings are:

```json
{
  "name": "scout-hubspot",
  "srcDir": "src",
  "platformVersion": "2026.09"
}
```

The relevant portion of the generated `src/app/app-hsmeta.json` would be:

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
    }
  }
}
```

This is a draft, not a CLI-generated or validated project. Private OAuth distribution is an allowlisted pilot and has HubSpot's account limit; marketplace distribution is a later decision. Verify the canonical production origin and actual API/association scopes before upload. HubSpot says account-level apps cannot currently be migrated to user-level, so make this decision before creating the app.

**Release blocker:** The local closer flow uses their own user-level token and refreshes it, but real user-level permissions, introspection and refresh behavior have not been verified. Keep the gate closed until pilot checks are complete. HubSpot supports the 2026-09 owners list and reading associations on a record; the closer uses the paginated owners list and a single meeting detail request per meeting, never bulk association operations.

After separate approval: using the existing development account and installed CLI, run `~/.local/scout-hubspot-cli/node_modules/.bin/hs account auth` and complete authentication privately; review the local draft and create/register the project using the current CLI workflow, choosing App, private distribution and OAuth. Compare generated configuration before upload. `hs project upload` creates or updates remote project resources and is a separate external action; do not run it without authorization. Once uploaded, the app component's Auth tab supplies a client ID and secret for server-only Railway configuration. A HubSpot administrator must approve/install the app and allow the pilot closer to authorize if required. Never paste credentials into chat or commit them.

Sources: https://developers.hubspot.com/docs/apps/developer-platform/build-apps/create-an-app ; https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/user-level-apps ; https://developers.hubspot.com/docs/developer-tooling/local-development/hubspot-cli/install-the-cli
