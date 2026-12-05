# HackTheArt newsletter template

Use `hacktheart-terminal.html` as the HTML localization and `hacktheart-terminal.txt` as the plain-text localization of a Posta template.

## Posta setup

1. Create a template named `hacktheart-newsletter` with English as its default language.
2. Create a template version and paste in the HTML and plain-text files.
3. Set the subject to `[HackTheArt] {{ headline }}`.
4. Preview with the contents of `sample-data.json` as template data.
5. Activate the version.
6. Create a campaign targeting the `HackTheArt Newsletter` subscriber list, select this template, and paste updated template data for that issue.
7. Send a test before sending or scheduling the campaign.

Posta replaces `{{ posta_web_view_url }}` and `{{ posta_unsubscribe_url }}` automatically for each recipient. In the editor preview, these reserved values appear as their variable names until a real message is sent.
