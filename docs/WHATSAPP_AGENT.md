# WhatsApp AI assistant (KadeHub COD)

Each COD business connects its own WhatsApp Business number. Claude answers customers from that business's items, fills a cart, collects the delivery details and sends an **order request**. A person approves the request, and only then is a real COD order created, through the same `CodService.createOrder` the Orders page uses (invoice number, plan limit and audit log all apply).

The page is **cod.kadehub.com/whatsapp**, with three tabs: Chats, Order requests and Settings. The AI is off for every business until its owner connects a number, **a KadeHub super admin approves it**, and the owner turns the AI on.

## Several numbers per business

One KadeHub account can have several WhatsApp numbers (up to `WA_MAX_NUMBERS`, default 5), for example a shop and the owner's classes. **Settings → WhatsApp numbers → Add another number** creates one. Each number has its own:

- connection (Meta details, verify token), KadeHub approval, suspension and AI limits (model, budget, answer quality, replies per hour), so KadeHub prices and bills each number on its own;
- business name (`label`; empty uses the COD business name), facts, instructions, languages, reply mode and AI on/off;
- assistant type:

| Type | Tools | For |
|---|---|---|
| `shop` | catalogue, cart, order requests (below) | COD selling, as before |
| `enquiries` | `save_enquiry`, `remember_customer`, `escalate_to_human` | a class, institute or other service: answers only from the number's **Business facts**, collects the student's name, grade and class with `save_enquiry`, and flags the chat **Needs you** ("New class enquiry: …") for staff to confirm. It never enrols, reserves a seat or takes payments, and keeps answering questions until a person replies. |

Chats belong to a number: the same customer writing to two numbers has two chats. The inbox shows every number's chats with a number filter. A number that was never approved and has no chats can be removed; others are disconnected instead. Migration `503_whatsapp_multi_number` moved every existing chat and AI usage row onto the business's existing number.

## AI packages (what a business pays KadeHub)

KadeHub sells the assistant **per WhatsApp number per month, by AI replies**. One AI reply is one answer the assistant writes (photos included). Customer messages and staff replies are free. Meta bills WhatsApp's own message charges to the business's card through the business's own Meta app; KadeHub pays only for Claude.

| Package | AI replies a month | LKR a month |
|---|---|---|
| AI Starter | 500 | 2,500 |
| AI Lite | 1,500 | 5,000 |
| AI Standard | 4,000 | 10,000 |
| AI Business | 10,000 | 20,000 |
| Top-up | +1,000 on the running month | 2,500 |

A business pays its COD plan (by orders) plus one AI package per number. The one-time LKR 35,000 **KadeHub setup** (KadeHub's team sets up the account: business details, products, couriers, WhatsApp numbers and the assistant's notes) is a COD package on the Billing page (`KADEHUB_SETUP` in `cod-plans.ts`, migration `105_cod_kadehub_setup`). It is setup work only: no plan, orders or AI replies come with it, paying it emails `SUPER_ADMIN_EMAIL`, and it can be bought once. It is required after the 14-day COD trial, together with a paid COD plan: without both the account locks and the AI stops replying (see the COD trial and lock in `PLATFORM.md`). Definitions are in `wa-packages.ts`; the packages live in the shared `package` table (product `cod`, seeded by `104_cod_whatsapp_ai_packages`), so prices can be changed in **Super admin → Packages** and they are sold through the existing bank-slip and OnePay checkout. Reply counts come from the code.

- **Buying.** The owner buys in **WhatsApp → Settings → AI package for this number**. The checkout carries the number (`wa_account_id`), and `BillingService.activateSubscription` hands WhatsApp packages to `WaPlans.activate` instead of changing the COD plan. A bank slip waits for super admin approval as usual. A slip for an AI package does not block a COD plan slip, or the other way round.
- **Rules.** Packages can be bought for approved numbers only. The same or a smaller package bought while one runs starts when it ends (a renewal). A bigger one starts now, and renewals already paid for move back behind it. A top-up adds to the period running now and needs a paid package. Every payment applies once (unique `payment_ref`), so the OnePay webhook and the return page can't add it twice.
- **No free trial.** A number's AI replies only while a package runs. Approval alone gives no replies, and numbers already live when packages arrived get none either: the owner buys a package, or a super admin gives one.
- **Running out.** With no package running, or every reply used, the AI doesn't reply and the chat is flagged for a person (like the budget). The owner gets one email at 90% and one when the replies are used up. The USD budget stays as KadeHub's safety cap on Claude spend.
- **Super admin.** Each live number's card shows its package and usage. **AI package** gives a package or a top-up paid outside the checkout, or a goodwill month (audited as `whatsapp.ai_package`).

## Approval by KadeHub

KadeHub pays for the AI, so every number is reviewed before it goes live, the same way Sunrays reviews its resellers' numbers.

```
owner sends details (Settings)  ->  checked with Meta, stored encrypted  ->  pending  ->  email to SUPER_ADMIN_EMAIL
super admin (Super Admin -> WhatsApp Approvals):
    approve  -> details re-checked with Meta, app subscribed to the number, AI limits set -> approved (live)
    reject   -> reason shown to the owner in Settings and by email; they fix the details and send again -> pending
    suspend  -> (a live number) webhook ignored, nothing sent, AI off -> approve again to resume
```

| State | Webhook messages | Sending | Owner can switch AI on |
|---|---|---|---|
| `none`, `pending`, `rejected` | acknowledged, not stored | refused | no |
| `approved` | stored and answered | yes | yes |
| `suspended` | acknowledged, not stored | refused (queued sends fail) | no, and can't resubmit |

- Nothing is subscribed at Meta until approval, so customer messages start arriving only once KadeHub approves.
- A pending number is reserved: no other business, and no other number of the same business, can submit the same Phone number ID.
- Each number is reviewed on its own: one card per number in the queue, showing its name, assistant type and how many numbers the business has. Approval, AI limits and audit entries (`entity_id` = the number's id) apply to that number only.
- A new token or app secret for the same approved number is checked with Meta and applied at once, without a new review. A different number goes back to `pending`.
- Each decision is compare-and-swap on the status and the number, so two admins, or an owner changing details mid-review, can't approve stale details. Decisions are written to the super admin Activity Log (`whatsapp.approve`, `whatsapp.reject`, `whatsapp.suspend`, `whatsapp.ai_limits`).
- The AI limits (model, monthly budget, answer quality, most AI replies per chat in an hour) are set on approval and changed later with **AI settings**. Only a super admin sets them, because KadeHub pays for Claude; the owner sees the budget and this month's cost but can't change any of them.
- Numbers that were connected before approvals existed are moved to `pending` with the AI off by migration `501_whatsapp_approval`.
- Emails use the existing SMTP settings. Without SMTP the request still appears in the queue, and the sidebar shows a count.

## How it works

```
Meta webhook -> POST /api/whatsapp/webhook (signature checked with the business's app secret)
             -> wa_message (one row per WhatsApp message id) + wa_chat
             -> wa_job "respond" (6 s debounce, so a burst of messages gets one reply)
             -> worker (every 3 s): Claude tool loop over the business's catalogue
             -> outgoing message: pending_approval (approve mode) or queued (auto mode)
             -> wa_job "send" -> WhatsApp Cloud API
order request (wa_order_draft) -> staff approves -> CodService.createOrder -> confirmation to the customer
```

| Area | Code |
|---|---|
| Schema | `backend/src/database/migrations-whatsapp-agent.ts` (migrations `500_whatsapp_agent`, `501_whatsapp_approval`, `502_whatsapp_haiku_default`, `503_whatsapp_multi_number`, `504_whatsapp_ai_packages`) |
| Cloud API, webhook parsing, signature | `backend/src/modules/whatsapp-agent/wa-cloud-api.ts` |
| Token encryption | `wa-secrets.ts` |
| Cart, prices, delivery, language helpers (no I/O) | `wa-pure.ts` |
| System prompt and rules | `wa-prompts.ts` |
| Tools Claude can call | `wa-tools.ts` |
| Tool loop | `wa-agent.ts` |
| Ingest, reply, package and budget checks, send | `wa-engine.service.ts` |
| AI packages: definitions, periods, replies used, activation | `wa-packages.ts`, `wa-plans.ts` |
| Order requests → COD orders | `wa-orders.service.ts` |
| KadeHub approval queue | `wa-approval.service.ts` |
| Emails (approval, decision, replies running low) | `wa-notifier.ts` |
| Inbox, settings, connect | `wa-admin.service.ts` |
| Queue and worker | `wa-jobs.ts`, `wa-worker.service.ts` |
| HTTP | `wa.controller.ts` |
| Dashboard | `frontend/src/app/cod/whatsapp`, `frontend/src/components/cod/whatsapp` (package card: `AiPackageCard.tsx`; shared checkout: `components/cod/Checkout.tsx`) |
| Approval queue | `frontend/src/app/super-admin/whatsapp` (`/api/super-admin/whatsapp/*`, super admins only, re-checked in the database) |

### What Claude can and cannot do

Shop numbers: `search_products`, `get_product`, `send_product_photo`, `cart_add`, `cart_set_quantity`, `cart_view`, `cart_clear`, `set_delivery_details`, `submit_order`, `check_order_status`, `remember_customer`, `escalate_to_human`. Enquiries numbers: `save_enquiry`, `remember_customer`, `escalate_to_human`. All are strict and scoped to the business that owns the chat; a call to a tool the number's assistant wasn't given is refused.

- Prices come only from the item's selling price in the database. Cost prices are never read.
- Claude cannot create, confirm or cancel an order. `submit_order` only stores a request for staff.
- `check_order_status` only sees orders whose customer phone matches the chat's WhatsApp number.
- Product photos are sent from the item's own image, never from a URL the model writes.
- When Claude doesn't know, a request is out of scope, the model refuses, or the tool loop runs long, the chat is handed to a person and marked **Needs you**.

### Safety limits

- **Approve mode is the default.** Every AI reply waits in the inbox until someone sends, edits or discards it. The owner can switch to automatic replies.
- **Model:** Claude Haiku 5.5 by default (cheap enough for a per-business monthly price). A super admin can move a business to Sonnet 5.5 or Opus 5.5. Haiku has no server-side refusal fallback; a refusal hands the chat to a person, like on the other models.
- **Monthly budget per number** (default $10, set by a super admin, never above `WA_MAX_MONTHLY_BUDGET_USD`). When it's reached, that number's AI stops and its chats are flagged for a person.
- **Hourly reply cap per chat** (default 20). Past it, the chat is handed to a person.
- **24-hour window.** WhatsApp only delivers free-form messages within 24 hours of the customer's last message. Sends after that are refused and the reply box is disabled.
- **Exactly once.** Approving an order request claims it first (`awaiting_staff → creating`), and the COD order carries `[WA-ORDER:<id>]` in its notes, so a double click, a second tab or a retry after a crash never creates two orders.
- **Taking over.** When staff reply or press **Take over**, the AI stops for that chat and its unsent drafts are discarded. **Hand back to AI** resumes from the next customer message.
- Access tokens and app secrets are stored AES-256-GCM encrypted and never returned by the API.

### Who sees what

| Capability | Default roles | Allows |
|---|---|---|
| `whatsapp` | Admin (owner), cashier | Inbox, replies, approving AI replies, viewing order requests |
| `orders_create` | Admin, cashier (unchanged) | Approving or rejecting order requests |
| `whatsapp_settings` | Admin only | Adding and removing numbers, buying AI packages, each number's name and assistant type, sending it for approval, AI on/off, reply mode, languages, notes and instructions |
| Super admin | KadeHub staff | Approving, rejecting and suspending numbers; AI model, budget, answer quality and reply limits; giving AI packages |

## Server setup

Add to `backend/.env`:

| Variable | Required | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | yes, for AI replies | KadeHub's key. All businesses' usage is billed here and metered per business in `wa_ai_usage`. Without it, messages still arrive and staff can reply. |
| `WA_SECRET_KEY` | yes | Encrypts each business's Meta token and app secret. Random, 32+ characters: `openssl rand -hex 32`. Falls back to `COD_COURIER_SECRET`. Changing it means every business reconnects. |
| `PUBLIC_API_URL` | yes | Public API base, e.g. `https://api.kadehub.com/api`. Used for the callback URL shown in Settings. |
| `WA_MAX_MONTHLY_BUDGET_USD` | no (100) | Highest monthly AI budget any number can get, whatever a super admin sets. |
| `WA_MAX_NUMBERS` | no (5) | Most WhatsApp numbers one business can add. |
| `SUPER_ADMIN_EMAIL`, `SMTP_*` | no | Approval request emails to KadeHub and decision emails to owners. |
| `NEXT_PUBLIC_APP_URL` | no | Links in those emails. |
| `WHATSAPP_GRAPH_VERSION` | no (`v24.0`) | Graph API version. |
| `WA_WORKER` | no | `off` stops the in-process worker on this instance. Run exactly one worker if you scale out. |
| `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET` | no | Only for a single platform-wide Meta app. Per-business values are used first. |

The API must be started with raw bodies kept (`rawBody: true` in `main.ts`, already set) so webhook signatures can be checked. Run migrations as usual; `500_whatsapp_agent` creates `wa_account`, `wa_chat`, `wa_message`, `wa_order_draft`, `wa_job` and `wa_ai_usage`, `501_whatsapp_approval` adds the approval columns and `503_whatsapp_multi_number` allows several numbers per business and `504_whatsapp_ai_packages` adds `wa_ai_plan` and `wa_ai_topup`, on Postgres and MySQL/MariaDB. 503 checks each step first, so a run that stopped halfway can run again; its `down` only works while every business has one number.

## Connecting a business (the owner does this in Settings)

1. At developers.facebook.com, create an app of type **Business** and add the **WhatsApp** product.
2. Add the business's phone number under **WhatsApp → API setup** and verify it.
3. Create a **System user** in Meta Business Settings, give it the app and the WhatsApp account, and generate a **permanent token** with `whatsapp_business_messaging` and `whatsapp_business_management`.
4. In **WhatsApp → Configuration**, paste the **Callback URL** and **Verify token** from KadeHub Settings, then subscribe to the **messages** field.
5. In KadeHub Settings, enter the Phone number ID, the WhatsApp Business Account ID, the token and the app secret (**App settings → Basic**) and press **Send to KadeHub for approval**. KadeHub checks the details with Meta and sends them for review.
6. A KadeHub super admin approves the number (or rejects it with a reason to fix). The owner gets an email either way.
7. Fill in **Business facts for the AI** (a shop: delivery time, exchanges, payment, and check the delivery charge; a class: classes, grades, days and times, fees, place, how to join), then turn the AI on. Keep **I approve every reply first** until you trust its answers.

A second number (for example the classes) is added with **Add another number** and then connected the same way. Numbers in the same Meta app share its webhook, so steps 1 and 4 are done once; each number still needs its own Phone number ID in KadeHub and its own approval.

## Tests

```
cd backend
npx jest src/modules/whatsapp-agent            # unit tests, no database
# throwaway databases, e.g. docker run --rm -e MYSQL_ROOT_PASSWORD=testpw -e MYSQL_DATABASE=wa_test -p 3399:3306 mysql:8.0
WA_TEST_MYSQL_URL=mysql://root@127.0.0.1:3306/wa_test npx jest src/modules/whatsapp-agent/__tests__/integration.spec.ts
WA_TEST_PG_URL=postgresql://postgres@127.0.0.1:5432/wa_test npx jest src/modules/whatsapp-agent/__tests__/integration.spec.ts
```

The integration tests refuse a database whose name doesn't contain `test`. They use fake Claude, WhatsApp and COD services, so they make no network calls.

## Not built yet

- Template messages, which are needed to message a customer more than 24 hours after their last message.
- Voice notes are not transcribed. The AI asks the customer to type.
- Automatic renewal. Packages are paid a month at a time; the owner renews from Settings (the 90% email reminds them).
