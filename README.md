# DinkusKit OpenClaw

<p align="center">
  <img alt="@dinkuskit/openclaw — Connect custom OpenClaw agents & gateways to EmDash CMS and DinkusKit stores" src="https://github.com/dinkuskit/openclaw/blob/main/.github/assets/dinkusclaw-readme-banner-16x9.jpg?raw=true" width="100%">
</p>

Connect your own [OpenClaw](https://github.com/openclaw/openclaw) agent to
[EmDash](https://github.com/emdash-cms/emdash). Ask about a saved entry,
review suggested wording and keep publishing under your control.

## Choose one installation

| Installation | Use it when |
| --- | --- |
| **EmDash Registry** (`dinkus-openclaw`) | You want a sandboxed admin workspace, an editor panel and agent pairing over HTTPS. |
| **Native integration** | You run a trusted Astro host and need streaming responses and a persistent connection to your OpenClaw gateway. |

The two profiles share one plugin identity and admin page. Install only one.
The [installation guide](https://github.com/dinkuskit/openclaw/blob/main/docs/guide.md#installation-profiles) explains the
host setup and which features each profile supports.

## Pair an agent on a sandboxed site

1. As an administrator, open **OpenClaw** in EmDash and copy the pairing
   command into your own trusted agent. The command contains a one-time
   code. Keep it private.
2. Choose **Check pairing status**. If the code expires, select
   **Rotate pairing code** and use the new command.
3. Open a saved entry and ask **OpenClaw Assistant** for a shorter title.

## Review a suggestion

The gateway runs the conversation. EmDash controls changes to your site.
Start with read-only access. When proposals are enabled, check the suggested
wording before saving a draft. Approving a content edit gives the agent no
extra authority to run commands on the gateway.

[Permissions and approvals](https://github.com/dinkuskit/openclaw/blob/main/docs/guide.md#security--authority-model) · [Agent templates](https://github.com/dinkuskit/openclaw/blob/main/docs/guide.md#agent-templates--custom-harnesses-agents-template) · [Run the checks](https://github.com/dinkuskit/openclaw/blob/main/docs/guide.md#verification) · [MIT license](LICENSE)
