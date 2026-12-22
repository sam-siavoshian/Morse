# Morse privacy policy

Effective date: 22 December 2026

This policy says what information Morse collects, what stays on your computer, where information goes, and the choices you have. It covers the Morse desktop app, the Morse website, your Morse account, and the online services Morse runs for them ("the service"). The [terms of service](terms.md) use the same words.

## In short

- Your apps, the features Morse builds into them, their data and the Morse server stay on your computer.
- Morse's online services keep your account, your plan and credits, and what each request used.
- When you ask for a feature, your request and what the model reads from the app go to OpenAI, through Morse's online services, to build it.
- Morse collects usage analytics, crash reports and recordings of its own windows with the words hidden. You can turn them off in Settings.
- Morse doesn't sell your information or use it for ads.

## 1. Who Morse is

Morse is responsible for your information. For the EU and UK GDPR, Morse is the controller.

Email: support@trymorse.xyz

## 2. What Morse collects

### Your account

- Your email address, and the one-time sign-in codes sent to it.
- Account details such as when you signed up and last signed in, and whether your account is suspended.

Accounts and sign-in run on Morse's own servers at Amazon Web Services. The app keeps your signed-in session in `~/.morse/account.json` on your computer, readable only by your user account.

### Payments

- Your plan, the credit packs you buy, what you paid, and when.
- Billing details that Stripe gives Morse: your name, billing country and postcode, the card brand and its last four digits, and the expiry date.

Stripe processes payments. Your full card number goes to Stripe, never to Morse.

### Usage and credits

For each step of a request that uses Morse's models, Morse records in your account:

- which model was used, how many tokens it read and wrote, and the credits charged;
- when it ran, and an ID for the step, so a step sent twice is charged once.

Morse needs this to charge credits, show your balance and keep its limits (such as how many requests you can send a minute). Morse's server passes the content of a request to OpenAI and back to your app. It keeps each step's answer from the model for up to a day, so a step whose answer was lost on the way can be sent again without being charged twice, then deletes it. Its logs keep IDs, counts and errors for 14 days, never the content.

### Usage analytics

The app sends product usage events, such as:

- that you opened the bar, sent a request, kept, changed or undid a feature, or opened a page in the Morse window;
- what kind of thing you asked for (for example, "export" or "timer") and whether the request was short or long. Your computer works this out, and your words aren't sent;
- that you signed in or out, opened a page to pay, or paid: which plan or credit pack, how much, and when;
- the kind of app a feature was for (for example, "built like a web page" or "the app's own program"), and a one-way code made from the app's ID, so the same app can be counted without its name;
- which model was used, the tokens and credits a request used, and what it cost Morse;
- whether you changed a setting, and for the model and this switch, the new value;
- your app version, operating system and its version, whether you are signed in, your plan, and a random ID for the install. Once you sign in, your account ID is used instead, linked to the install ID.

Analytics events don't include what you typed or said, the app's name, window titles or file paths, the app's code or content, screenshots, or the data your features keep. Morse sends only the events and details on a fixed list, and asks the analytics provider not to work out your location from your IP address.

### Recordings of Morse's own windows

The app records how its own two windows are used: the bar and the Morse window. A recording shows where the buttons are, where the pointer goes and what is clicked. Before it leaves your computer, Morse hides the words: only the fixed words on Morse's own buttons and pages can be read. What you type, the names and icons of your apps, your features and Morse's answers are replaced or left out. The app under the bar, and the rest of your screen, are never recorded.

If you had Morse before version 2.1.27, recordings start 30 days after Morse tells you about them in the app. You can turn them off before then.

### Crash reports

When the app or one of its parts crashes or hits an error, it sends a crash report: the error message, a stack trace, the app version, the operating system, and the random install ID (or your account ID once you sign in). Before it is sent, Morse removes file paths outside Morse itself, your home folder and user name, web addresses, email addresses and anything that looks like a key.

### One switch

**Usage analytics, recordings and crash reports are on by default.** One switch turns all of them off: Settings, **Share usage and crash reports**. Off, the app stops sending them at once, and drops what it hadn't sent yet.

### Support

If you email Morse, Morse keeps your email address, what you wrote, and anything you attach.

### The website

The website keeps standard server logs: your IP address, browser, the pages you asked for, and when.

It also uses analytics: the pages you see, what you click, where you came from, your browser and kind of computer, a rough location worked out from your IP address, and a recording of the visit (the page, the pointer and scrolling, never what you type). See section 9 for your choice about this.

## 3. What stays on your computer

These stay on your computer. Morse's online services don't receive them, except for what goes to an AI model while it works on a request (section 4):

| What | Where |
|---|---|
| The apps you change | Where they are installed. Morse doesn't edit their files. |
| Your saved features | `~/.morse/mods/` |
| What Morse learned about each app | `~/.morse/dossiers/` |
| The Morse server (also called the Morse Backend) and each feature's data | `~/.morse/backend/` |
| Settings, your signed-in session, and keys you give a feature | `~/.morse/`, which only your user account can open |

The Morse server runs only on your computer. Only programs on your computer can reach it, and only with a secret key Morse makes for you. A feature can connect only to the websites it lists, and the first time it wants to, Morse asks you. A key you type in for a feature stays on your computer. What a feature sends to those websites is under their privacy policies.

When you speak instead of typing, Morse uses a speech-to-text program on your computer if you have one. Otherwise it uses the online service you set up, under that service's policy.

## 4. What goes to OpenAI, and when

Morse sends information to OpenAI only while Morse's models work on a request you made. It goes through Morse's server, which adds Morse's instructions and calls OpenAI. Then OpenAI receives:

- what you typed or said;
- the app's name and window;
- what Morse learned about how the app works, worked out on your computer;
- the app's code and structure that the model reads while it works;
- screenshots and page content it looks at, which can include whatever the app shows at that moment, such as your messages or documents;
- the results of the tools it uses, such as the replies of the feature's part on the Morse server.

OpenAI uses this to generate the change. Morse uses OpenAI's API. Under OpenAI's API terms at the time of writing, OpenAI doesn't use API data to train its models by default, and may keep it for up to 30 days to detect abuse. See [OpenAI's privacy policy](https://openai.com/policies/privacy-policy).

What you can do:

- Close or hide anything private in the app before you send a request.

## 5. How Morse uses information

| Use | Information | Legal basis (EU and UK) |
|---|---|---|
| Run your account and sign you in | Account | Contract |
| Build the features you ask for | Request content sent to OpenAI | Contract |
| Charge credits, bill you, show your balance | Payments, usage and credits | Contract |
| Keep tax and accounting records | Payments | Legal obligation |
| Fix crashes and errors | Crash reports, recordings | Legitimate interests: keeping Morse working |
| Understand how the app is used, and improve it | Usage analytics, recordings | Legitimate interests: improving Morse. You can turn it off. |
| Understand how the website is used, and improve it | Website analytics and recordings | Consent |
| Stop abuse and fraud, and enforce the terms | Account, usage and credits, logs | Legitimate interests: protecting users and the service |
| Answer you | Support emails | Contract or legitimate interests |
| Tell you about changes to the service, the terms or prices | Account | Contract or legal obligation |

Morse doesn't sell your information, share it for advertising, or use it to train AI models. Morse sends marketing email only if you agree to it, and every such email has a link to stop them.

## 6. Who processes information for Morse

These companies process information for Morse, only to provide the service:

| Company | What they do | What they receive |
|---|---|---|
| Stripe | Payments | Payments, and your full card details |
| OpenAI | Morse's models | Request content (section 4), and a one-way code made from your account ID, which OpenAI uses to spot abuse |
| Amazon Web Services | Morse's servers: accounts and sign-in, credits, the server that runs Morse's models, and email (sign-in codes and support email) | Account, request content on its way to OpenAI, usage and credits, support emails |
| PostHog | Usage analytics, recordings and crash reports, for the app and the website | Analytics, recordings and crash reports |
| Vercel | The website | Website logs |

Morse may also share information:

- when the law requires it, such as a valid court order;
- to protect people's safety, or Morse's rights, or to stop fraud or abuse;
- with a company that takes over Morse or the service, which must keep to this policy or tell you first.

## 7. Where information is stored

Morse's online services and its processors store information in the United States. Processors may handle it in other countries too.

When information from the EU, the UK or Switzerland goes to a country without an adequacy decision, Morse uses the European Commission's standard contractual clauses (with the UK addendum), or another transfer method the law allows. You can ask Morse for a copy.

## 8. How long Morse keeps information

| Information | How long |
|---|---|
| Account | While your account is open, then deleted within 30 days of closing it |
| Payment records | 7 years, or as long as tax and accounting law requires |
| Usage and credits per request | While your account is open, then kept with payment records where needed for billing |
| A step's answer from the model, on Morse's server | Up to 1 day |
| Morse's server logs (IDs, counts and errors) | 14 days |
| Usage analytics | 12 months |
| Recordings | 30 days |
| Crash reports | 90 days |
| Support emails | 2 years after the conversation ends |
| Website logs | 30 days |
| Request content at OpenAI | Under OpenAI's policy (section 4) |

Morse may keep information longer where the law requires it, or to settle a dispute or stop abuse. Information on your computer stays until you remove it.

## 9. Cookies on the website

The website uses:

- **Needed cookies and storage**, to sign you in and remember your choices, such as light or dark.
- **Analytics cookies**, to see how the website is used and record visits, from the analytics provider in section 6. Where the law requires it, the website asks before setting them. You can change your choice at any time with **Cookies** at the foot of every page.

The website doesn't use advertising cookies. You can also block or delete cookies in your browser. The desktop app doesn't use cookies for analytics; it uses the setting in section 2.

## 10. Your rights

Wherever you live, you can:

- **see** the information Morse holds about you;
- **get a copy** of it in a common format;
- **correct** it;
- **delete** it, by closing your account or asking Morse;
- **turn off** usage analytics, recordings and crash reports in Settings;
- **stop** marketing email.

To use these rights, email support@trymorse.xyz from your account's email address. Morse may need to confirm it's you. Morse answers within one month, or sooner where the law requires. It's free.

To delete what's on your computer, remove Morse and the `~/.morse/` folder. Morse can't reach it.

### EU, UK and Swiss residents

Under the GDPR and UK GDPR you also have the right to:

- limit how Morse uses your information;
- object to uses based on legitimate interests, including analytics;
- withdraw consent at any time, where Morse relies on it;
- complain to your data protection authority. In the UK, that's the Information Commissioner's Office.

### California residents

Under the CCPA, as changed by the CPRA:

- In the last 12 months Morse collected: identifiers (email, install ID, IP address), commercial information (plans, packs, credits), internet activity (usage analytics, recordings, crash reports, website logs), and the request content sent to OpenAI. The sources, uses and processors are in sections 2 to 6.
- You can ask to know what Morse collected, to delete it, and to correct it.
- Morse doesn't sell or share personal information, as the CCPA defines those words, and doesn't use sensitive personal information for anything beyond providing the service.
- Morse won't treat you differently for using these rights.
- Someone you authorise can make a request for you. Morse may ask them for proof.

Other US states give similar rights. Morse offers them to everyone in the US.

## 11. Children

Morse isn't made for children. It isn't for anyone under 13, or under 16 in the EEA, and Morse doesn't knowingly collect information from them. The terms also require account holders to be adults. If you think a child has given Morse information, email support@trymorse.xyz and Morse will delete it.

## 12. Security

- Information travels to and from Morse's online services over encrypted connections.
- Morse's processors encrypt stored information.
- Sign-in uses one-time codes sent to your email, not passwords.
- Morse limits who can see information to the people who need it to run the service.
- On your computer, Morse's folder is readable only by your user account, and the Morse server accepts only programs on your computer that have its secret key.

No system is perfectly secure. If a breach affects your information, Morse will tell you and the authorities as the law requires.

## 13. Changes to this policy

Morse may change this policy. For a change that matters, Morse will tell you at least 30 days before it applies, by email or in the app. The date at the top shows the current version.

## 14. Contact

Morse
Email: support@trymorse.xyz
