# mcp-ruoka

Unofficial MCP server for searching Finnish grocery and alcohol products across [K-Ruoka](https://www.k-ruoka.fi), [S-Kaupat](https://www.s-kaupat.fi), and [Alko](https://www.alko.fi).

- **K-Ruoka** — Playwright browser with stealth plugin (Cloudflare Turnstile bypass)
- **S-Kaupat** — Direct HTTP; one GraphQL query per search returns prices, offers, aisles, allergens and nutrition together (the browser is only a fallback when plain requests are blocked)
- **Alko** — Direct HTTP with NextAuth guest session (no browser needed)

## Tools

- **search_products** — Search products by query. Supports all three chains. `storeId` required for K-Ruoka/S-Kaupat, optional for Alko (national catalog). S-Kaupat products on offer carry `offer` (normal price, end date, 30-day lowest price, or a bundle deal such as "2 kpl = 3 €"). `avoidBrands` (also on `find_recipe_ingredients` and `plan_meals`) keeps brands out.
- **get_stores** — List stores, optionally filtered by city and/or chain.
- **find_recipe_ingredients** — Check a recipe's ingredients against one K-Ruoka/S-Kaupat store. The calling model supplies Finnish search terms for each English ingredient (best guess first, then synonyms); the tool tries them in order and returns the first matching products with prices. Mark staples the cook likely owns (oil, salt, sugar, common dried spices) with `pantry: true`: they are still looked up and priced, but costed in a separate `pantryCost` so `cost` covers only what must be bought. Pass each ingredient's total `quantity` and the `servings` count to also get costs: packs needed, whole-pack (basket) vs pro-rata (used) cost per product, and recipe totals including per person. Pass `avoidAllergens` (Finnish and English terms, e.g. for cashews `cashew`, `cashewpähkin`, `kasjupähkin`) to check each candidate's declared allergens and ingredient list: flagged products are reported and never used in the cost totals. A clean result is not a safety guarantee (traces are not visible), so check the label; a product whose label the store does not show is `unknown`, never clean. General nut terms (`pähkin`, `nut`) skip nutmeg and coconut. Offers and bundle deals are used in the costs, counter goods sold by the kilo cost the exact weight needed, and loose produce can be given in pieces (average piece weights come from the store). Typical flow: `get_stores` with the city → pick a store → `find_recipe_ingredients`. `includeLocation` adds in-store aisle/floor for S-Kaupat (each product gets a `locationStatus`; answers are cached for hours, and lookups that miss the call's ~50 s budget finish in the background so repeating the call returns them). Live shelf stock is not available from the chain APIs used here.
- **save_recipe / list_recipes / get_recipe / delete_recipe** — A personal recipe book stored in `recipes.json` (in `RUOKA_DATA_DIR`, default `~/.mcp-ruoka`; `/data` in the Home Assistant app, so it survives updates). Recipes keep their Finnish search terms, so they can be priced and scaled to any number of servings without translating again.
- **Recipe tags** — `save_recipe` requires the method (`steps`) and also stores `protein` (`white_meat`, `red_meat`, `fish`, `vegetarian`, `other`), `vegetables` (the meal includes vegetables or a salad) and `nutrition` per portion (kcal, protein, carbs and fat, all required). `find_recipe_ingredients` also returns `estimatedCost` (the meal's price per portion and in total when looked up, pro-rata and including staples, plus the whole packs to buy), which (with the store name, `storeName`, remembered from `get_stores` or passed by the model) is saved with the recipe so it keeps the price it had when it was created; meals saved from a plan keep the price from that plan. `find_recipe_ingredients` with `includeNutrition` (S-Kaupat) calculates these from the store's own nutrition labels (per 100 g/ml values scaled by the amounts in the recipe) and the model saves them with `source: store_data`; where the store has no label the model estimates them instead. Check a label lookup with `bun scripts/check-skaupat-nutrition.ts <ean> <storeId>`.
- **plan_meals** — Prices a whole week of meals at one store as a single shopping list. Needs from every meal are pooled per ingredient, so one bag of carrots can serve several dinners. For each ingredient it picks the pack combination covering the total (`preference`: `cheapest` or `least_waste`) and reports the leftover amount and its value, what pooling saved compared with buying per meal, the cost drivers, and the result against an optional `budget` (pantry staples excluded). It also checks the week is balanced (`balance`): every meal needs a protein type and vegetables or a salad, and the plan should include white meat, red meat and fish with red meat limited (`requireProteins`, `maxRedMeatMeals`, optional `minProteinPerPortionG`), and it reports calories and protein per portion (`nutrition`). The model designs the menu and calls it repeatedly, using `waste.alerts` to put leftovers into later meals until the plan fits the budget.
- **list_offers** — The food on offer at the default store and Lidl, with dates, and the saved recipes that use it, so a menu can be built around what is cheap. The same matching is behind the **On offer now** filter on the Recipes page: offer names are compared with the ingredients' Finnish search terms (`src/offer-match.ts`), strictly, so an offer can be missed but a wrong one should be rare. Pantry staples do not count.
- **price_recipes / recipe_pricing_status / change_recipe_ingredients** — Prices saved recipes at the default store in the background (`unpriced`, `incomplete` or `all`), without Xtra products or ones flagged for cashew, walnut or peanut, and saves the price with each recipe. The status lists what could not be found or priced, per ingredient; an ingredient can then be changed in every recipe that uses it. The **Prices** box under the recipe list runs the same job.
- **rate_recipe** — Rate a saved recipe 1-5 stars with an optional review. Ratings show in `list_recipes`, so the model can favour well-liked recipes when planning.

- **list_meal_plans / get_meal_plan / delete_meal_plan** — Meal plans saved with `plan_meals` and `saveAs` (stored in `plans.json` next to the recipes). A saved plan keeps the meals, shopping list by product and aisle, totals, budget, balance report and nutrition summary. Each saved meal keeps its method (copied from the saved recipe, or passed as `steps` for an inline meal) and its calories and macros per portion; if a meal brings no figures they are calculated from the store's nutrition labels for the chosen products (meals with uncountable ingredients are marked partial). Ingredients that could not be priced (not found in the store, or given without a quantity) are saved too and shown under "Not priced" so they are never silently left out of the total. Plans can be rated 1-5 with a review (`rate_meal_plan`, or in the panel; re-saving keeps the rating), and each meal that is not yet a recipe has a **Save to recipes** button in the panel that stores it (ingredients with Finnish terms, method, protein type, nutrition when complete) in the recipe book and links the meal to it. Saving under an existing name replaces the plan and keeps the ticks for products still on the list. `plan_meals` and `get_meal_plan` answer in compact JSON without product links (saved plans keep them), because the model carries the answer through the rest of the conversation: for a nine-dinner plan that roughly halves its size.

### Home-screen app (no Home Assistant UI)

The panel is also served as a standalone web app at `https://<hostname>.<tailnet>.ts.net:8443`, through `tailscale serve` (private to your tailnet, not Funnel) to a listener bound to localhost (`RUOKA_UI_STANDALONE_PORT`, 3003). Only the Tailscale login of the node's owner is let in (`Tailscale-User-Login`, set by Tailscale itself; add others with the `ui_allowed_logins` option). Open it in Safari and use Share, then Add to Home Screen: it gets its own Ruoka icon and opens full screen. Your tailnet policy must allow `tcp:8443` to the node. Icons are rendered from `src/ui/icons/icon.svg` with `CHROMIUM_PATH=... bun scripts/make-icons.ts`.

### Securing the public endpoint

The Funnel makes `/mcp` reachable from the internet, so the server defends itself: every request to `/mcp` needs a valid token; the OAuth flow only hands codes to Claude's own callback URLs (`redirect_uri` allowlist, `OAUTH_REDIRECT_URIS` adds more); a code can only be exchanged with the client secret (the client id alone is not enough), and so can a refresh token; refreshing never extends a sign-in past 90 days, so a leaked refresh token stops working by then at the latest; and after 10 failed attempts in 5 minutes from one address that address gets 429 for a while (counted per address, so a stranger cannot lock Claude out, and Claude's renewals with valid credentials always go through). The static `MCP_AUTH_TOKEN` never expires, so it is only accepted from local clients, never through Funnel. With Tailscale the servers listen on `127.0.0.2`, because Tailscale's userspace networking hands direct tailnet connections to `127.0.0.1`, where they would look like trusted proxy traffic. OAuth discovery advertises the Tailscale name (`RUOKA_PUBLIC_URL`) instead of the request's Host header. The recipe app refuses changes sent from other websites (`Sec-Fetch-Site`/`Origin`), since on the standalone address Tailscale vouches for every request from your devices, and the standalone app refuses to be framed by other sites. Request bodies on the public listener are capped at 4 MB, one token can hold at most 50 MCP sessions (the least recently used is closed first), sign-in failures from IPv6 are counted per /64 network, and free-text tool inputs and remembered store names have length limits. The headless browser uses Chromium's sandbox whenever the server does not run as root (the Home Assistant app's container does, so there it runs without one). Optionally `MCP_ALLOWED_IPS` (app option `mcp_allowed_ips`, comma-separated addresses or CIDR ranges) limits `/mcp`, `/token` and the discovery documents to those sources. Tailscale Funnel has no IP allowlist of its own, so the check is made in the app on the client address Tailscale forwards (`X-Forwarded-For`, believed only when it comes from the local Tailscale proxy, last entry only). Look before you lock: every new MCP session logs `clientIp` and `ipSource`, so confirm Claude's calls show up with a real address in Anthropic's published outbound range before turning the allowlist on, because with an address that cannot be determined the check refuses the request.

### Phone alerts

Set `notify_service` in the app configuration to a Home Assistant notify service, for example `notify.mobile_app_your_phone` (Developer tools → Actions lists yours). The app then sends a notification when the failed-sign-in limit trips (at most one per 30 minutes) or when the IP allowlist refuses a request (at most one per 6 hours, since scanners hit public addresses all day); the next alert says how many were held back in between. It talks to Home Assistant through the Supervisor (`homeassistant_api: true`), so nothing else needs configuring. **Send a test notification** on the Backup & restore screen checks the setup. Leave the option empty to turn alerts off.

### Dinner menu in Home Assistant

Inside the Home Assistant app the server keeps a `sensor.ruoka_dinner_menu` entity up to date: its state is tonight's dinner (or "Nothing planned"), `days` lists today and the next six days (`date`, `label`, `dish`, `recipe`, `plan`, `protein`, `icon`), and the same days are repeated as plain text for e-ink displays and other simple clients: `day_1` … `day_7` (`Mon 16 Nov~Salmon soup`) and `day_1_full` … `day_7_full` (`2026-11-16~Mon 16 Nov~pot~Salmon soup`, with `-` as the dish and `none` as the icon when nothing is planned). The icon names a food picture for the dish (`pizza`, `taco`, `burger`, `pot`, `pasta`, `noodles`, `fish`, `chicken`, `steak`, `egg`, `rice`, `veg` or `dinner`), chosen from words in the dish name and, where the name doesn't say, from the meal's or its recipe's protein tag (`src/home-assistant/dish-icon.ts`). A meal is placed on a day by its `date` (YYYY-MM-DD, which `plan_meals` accepts per meal and the family plan prompt asks for) or, for plans saved without one, by a date in its slot name such as "Wed 21 Oct dinner"; meals named only by weekday are left off. When two saved plans cover the same evening, the one saved last wins; lunches and breakfasts are skipped. Each day's `recipe` is the saved recipe's id, and the Recipes page opens it directly when its address ends in `#recipe=<id>` (or the meal plans with `#plans`), which is how Koti's dinner card links to tonight's recipe. The sensor is refreshed whenever plans change and every minute, which also brings it back within a minute after a Home Assistant restart (states set through the API are not stored).

### Kindle cookbook and "Open on Kindle"

The app builds an EPUB cookbook for e-ink readers (`src/kindle/cookbook.ts`): a contents page grouped by fish, chicken, meat, vegetarian and brunch, a **This week** page with the coming dinners (the same days as the dinner menu sensor, each linked to its recipe) and the shopping list of every current plan grouped by store aisle (items already ticked in the panel are left out), one page per recipe (ingredients to buy, cupboard staples, method, notes, which day it is planned for) and an index by main ingredient. Planned meals that were never saved as recipes get a page too, under "From this week's plan". The book is rebuilt on each request from the current data; the same data gives byte-identical files, so a reader can skip downloads by ETag.

The cookbook has a cover (`src/kindle/cookbook-cover.png`, drawn from `src/kindle/cookbook-cover.svg` at the Paperwhite's 1072×1448). To show it while the Kindle sleeps, set KOReader's **Settings → Screen → Sleep screen → Wallpaper** to show the book cover; KOReader shows the cover of the last book open, so every book the app sends carries the same cover. Emoji are left out of every book, since the Kindle's fonts would show them as empty boxes.

Recipe screens have an **📖 Open on Kindle** button. It records a request for that recipe at the servings shown; the KOReader plugin in `kindle/ruoka.koplugin` asks for pending requests every 5 seconds while KOReader is open (backing off to once a minute when the app is unreachable), downloads the recipe as a one-recipe book, opens it, and reports back, so the button can show "Opened on the Kindle". A request nobody picks up expires after 10 minutes. The plugin also refreshes the full cookbook at start, on waking and every 30 minutes, into `documents/Ruoka-Cookbook.epub`, and adds a **Ruoka cookbook** menu under Tools (update now, open the cookbook, on/off, server address).

The Kindle cannot log in to Home Assistant, so this side is served by a separate listener (`RUOKA_KINDLE_PORT`, 3004) that the app maps to the host's port 3004 (Network tab; clear it to turn the feature off). It is meant for the home network only and does not go through Tailscale or the Funnel. It answers only `GET`/`HEAD /cookbook.epub`, `GET /kindle/request`, the requested recipe at `/kindle/recipe/<request id>.epub` and `POST /kindle/opened/<request id>`; everything else is 404, recipes cannot be fetched by name, and nothing can be changed apart from marking the handed-out request as opened. The cookbook contains your recipes and current shopping lists (including notes such as portion counts and the store), so do not forward the port to the internet.

Recipes found on the web can be sent too: `POST api/kindle/open-url` with `{"url": "https://..."}` reads the page's schema.org Recipe data (JSON-LD, which nearly every recipe site publishes), builds a one-recipe book (ingredients as the site writes them, method with its sections, times, servings, source) and opens it on the Kindle the same way. Sites that refuse plain requests (bot protection, e.g. K-Ruoka) are loaded in the app's browser instead. Only public http(s) pages are fetched: private and home-network addresses are refused, on the first link, on every redirect and for everything the browser page loads. On an iPhone this goes in the share sheet with a Shortcut that sends the shared URL to the standalone app address (`https://<hostname>.<tailnet>.ts.net:8443/api/kindle/open-url`, Tailscale login required): *Receive URLs from Share Sheet → Get Contents of URL (POST, JSON body `url` = Shortcut Input) → Show Notification* with the answer's `message`. These two addresses always answer HTTP 200 with `ok` true or false and the reason in `message`, because Shortcuts shows an error answer as raw JSON instead of reading its fields.

The same page can be kept in the recipe book instead: `POST api/recipes/import-url` with `{"url": "https://..."}` saves it as a recipe tagged `from-web`, with the source in its notes. Ingredient lines are read into amounts in the book's units (spoons, cups and dl become ml, oz and lb become g), and each ingredient's name as written becomes its shop search term, which suits Finnish sites. Other sites' terms are placeholders until Claude tidies them (for example "tidy my from-web recipes"). A recipe whose name is already in the book is never overwritten (HTTP 409). A second Shortcut with this address gives the share sheet a *Save to Ruoka* entry.

Instagram posts (`/p/`, `/reel/`) work with both addresses. They carry no recipe data, so the caption is read from the post's public embed page, or, when that page leaves it out (as some reels do), from the post page's preview tags (no login; private posts are refused). *Send to Kindle* shows the caption as a one-page book, with bullet and numbered lines as lists. *Save to Ruoka* keeps it in an inbox (`drafts.json` in the data directory, not part of backups) for Claude: the `list_recipe_drafts` tool lists the inbox, Claude saves each draft as a real recipe with `save_recipe` and `fromDraft`, and `delete_recipe_draft` drops a caption with no recipe in it. The Recipes screen shows the inbox at the top while anything is waiting, each post with its caption, a link to it, *Remove*, and *Add to app*, which opens a Claude chat already asking it to make the recipe from that draft (`GET api/drafts`, `DELETE api/drafts/<id>`). The list refreshes when you come back to the app.

The inbox does not need polling. Create a scheduled task at claude.ai/code/routines with the Ruoka connector, add an **API** trigger to it, and put the address and token it shows in the app options `routine_url` and `routine_token`. The app then starts that task two minutes after the last new post or photo arrives (nothing is sent if the inbox has been emptied by then). A failed start is logged and not retried; the draft stays in the inbox for *Add to app*.

Home Assistant can send tonight's dinner too, so a button elsewhere in the house can put the recipe on the Kindle. The app reads commands from its stdin (`stdin: true`), which an automation writes with the `hassio.addon_stdin` action: `{"kindle": {"day": "2026-11-16"}}` (or the label the display shows, such as `Mon 16 Nov`, whose year is then guessed) sends that evening's dinner from the saved meal plans. The saved recipe is used when the meal links to one or has the same name, scaled to the plan's servings; otherwise the meal's own ingredients and method from the plan become a one-recipe book. The answer is published as `sensor.ruoka_kindle`, its state `<message>~<date>~<time>`: the message ("Sent to the Kindle", "Open KOReader on the Kindle" when the Kindle has not asked lately, "Nothing planned for Thu 19 Nov", "No recipe for ...", "Unknown day"), the evening it answers (`-` when the day was not understood) so a display can ignore answers meant for someone else, and the time so that a repeated answer is still a new state. When the Kindle then opens the book, the sensor changes to "Opened on the Kindle" for the same evening. Firmware that reads only up to the first `~` still gets the message. The Xteink X4 dinner display uses this for its Cook button.

The Kindle also gets tonight's dinner by itself. Between 16:00 and 21:00 (the app's local time), the first time the Kindle asks for a request (KOReader open, or just woken) and nothing has been sent to it since 16:00, the app sends that evening's planned dinner the same way, so it opens when someone picks the Kindle up to cook. It happens once an evening: a recipe sent afterwards, from the app or the X4, is left alone. A dinner the Kindle never fetched expires after ten minutes and is offered again on the next look. Evenings with nothing planned send nothing. The plugin needs no update for this.

To install the plugin on a jailbroken Kindle (or any KOReader device), copy `kindle/ruoka.koplugin` to `koreader/plugins/`, put the server address in `koreader/plugins/ruoka.koplugin/server.txt` (for example `http://192.168.1.10:3004`, Home Assistant's LAN address) or set it later in the plugin's menu, and restart KOReader. On a Kindle the books go to `documents/`; on other devices to KOReader's home folder. The plugin names its release in its requests, and `api/kindle/status` shows it as `pluginVersion` (`null` for the first release), so you can tell whether a new plugin has been copied over. The app's log also names the release (`Kindle plugin release 2`) the first time the Kindle asks after a restart and whenever it changes. A recipe that fails to download is tried again on the next polls (five tries) before the plugin gives up with a message, and the half-hourly cookbook refresh waits while the cookbook is open (**Update cookbook now** in the menu still replaces it and reloads it).

The Kindle's routes are a contract with the plugin, which is only updated by hand: new server releases keep them working for old plugins (`src/kindle/kindle.test.ts` pins them).

### Recipes from photos

**📷 Add from photo** on the Recipes tab takes up to four pictures of one recipe (a cookbook page, a card, a packet) with the phone's camera or from its library. The page redraws each one as a small JPEG before sending it, which also removes the place it was taken, and the app keeps them in the inbox (`draft-photos` in the data directory, not part of backups).

Each photo then gives two results. The first is a page to read: the paper is made white and the print dark, while photos on the page keep natural colours. It is straightened and cropped only when the whole page is clearly seen, so nothing written is cut away. The second is the dish: the biggest photo on the page is cut out with its light put right, and becomes the recipe's picture. The inbox shows the result, with **↻ Turn** and **Show original** under each photo; Claude reads the version that is showing. The original stays until the recipe is saved. The cleaner is a copy of Kela helper's (`src/photos/scanner.py`, Python and OpenCV) with what cookbook pages need on top (`src/photos/cookbook.py`), run as a separate program with limits on time and memory. `RUOKA_PYTHON` names the Python to use, with `src/photos/requirements.txt` installed; without it photos are kept as they were taken.

The app cannot read recipes from pictures itself: **✨ Add to app** opens Claude, which looks at them with the `get_recipe_draft_photo` tool, translates the recipe, converts cups, ounces, sticks and °F to grams, millilitres and °C, adds Finnish search terms and saves it. The photos are deleted once the recipe is saved.

### Pictures of the dish

A recipe saved from a website gets the site's own picture (schema.org `image`), and an Instagram post the post's picture when Instagram gives one. A photographed page gives the photo of the dish on it. When the app finds none, or the wrong one, Claude marks where it is and the app cuts it from the original photo (`dishPhoto` of `save_recipe`). **More › Add picture** on a recipe adds, changes or removes one by hand. Pictures are redrawn at 1000 pixels or less, kept in `pictures/` in the data directory and included in backups. A picture that cannot be fetched is left out; the recipe is saved all the same.

### Shopping lists, week plans and cooking without Claude

These run in the app itself, at the default store, and use no Claude allowance. Xtra products and ones flagged for cashew, walnut or peanut are never chosen (`src/household.ts`).

- **🛒 Shopping list** on a recipe prices it for the chosen servings and saves it on the Meal plans tab, by aisle, with tick boxes.
- **🗓️ Plan a week** on the Meal plans tab fills the family week from the saved recipes: by hand, or suggested by rating, current offers at the default store, price and what was planned lately, with fish and white meat and at most two red meat dinners. Only recipes tagged `dinner` that include vegetables are suggested. **Price and save** makes the shopping list.
- **🔄 Refresh prices** looks up a saved plan again and keeps its ticks and rating. If lookups fail, the plan stays as it was.
- **Change** next to an ingredient, or **Change product** on a shopping list, picks another product from the store. The recipe remembers it and it is bought from then on; if the store stops selling it, the Finnish search terms are used again.
- **👩‍🍳 Start cooking** shows the method one step at a time, with a timer for every time in a step. Timers ring while the page is open and the screen is on.

### Offers tab

Lists today's food offers from the default store (`RUOKA_DEFAULT_STORE_ID`) and Lidl, by category or biggest saving. Each shop is read once a day, the first time the tab is opened: the S-Kaupat API cannot list offers, so the app reads the store's food categories (about 35 requests, 20 seconds); Lidl's come from its offer pages and product search, which together cover the food in the Lidl magazine, including food sold there at its normal price. Its non-food offers are under **Middle aisle**. Lidl prices that need the Lidl Plus app are marked, and next week's are shown with their start date. K-Ruoka cannot list offers either, so the K-store in `RUOKA_K_RUOKA_STORE_ID` is searched for some 40 everyday foods; only its Plussa offers are listed, while prices count its ordinary price cuts too. Xtra products are left out. Offers are not checked for allergens.

Not covered: **K-Citymarket** and other K-Ruoka stores, whose offer fields are not known yet (the app logs a few samples as "K-Ruoka offer fields" when products are searched there), and **Alko**, which keeps campaign dates on a few dozen alcohol-free products; `search_products` shows a running Alko campaign as an `offer`.

### Backup and restore

The app also saves a zip of everything once a day to `backups/ruoka-daily-YYYY-MM-DD.zip` in the data folder (the last 7 are kept, nothing is written while there are no recipes or plans). They are listed under **Saved backups** on the same screen, each with a download button. These copies live on the same disk as the data, so download one now and then to keep it elsewhere.

The download button in the panel's header opens **Backup & restore**. Export gives one zip (`manifest.json`, `recipes.json`, `plans.json`, `stores.json`, `pictures/`): recipes with ratings, prices and pictures, meal plans with ticked items, and store names. Import checks the file first (a preview of what is new and what already exists), then applies it as *add only what is missing* (default), *add and update* (the file wins on a match) or *replace everything*. Nothing is applied unless every file in the zip is valid, and each import first saves a copy of the current data to `backups/` in the data folder (the last 5 are kept). The zip is read and written by `src/zip.ts`, with size limits against crafted archives. The same files can be fetched with `GET api/backup`.

### Cook with Claude / Shop with Claude

Recipe and plan screens have buttons that open a new Claude chat with a ready-made message (`https://claude.ai/new?q=...`; a "Copy message" link is the fallback). "Cook with Claude" asks for an interactive cooking card with an ingredient checklist and step-by-step timers; "Shop with Claude" asks for the shopping list grouped by aisle for the default store. Because a new chat does not carry project instructions, the message names the store and tool arguments and appends `claude_prompt_note` (the app options `default_store_id`, `default_store_name` and `claude_prompt_note`). The Meal plans tab also has "Create family meal plan for this week": it asks Claude to first ask for a budget and a theme, then plans the 9 dinners from Wednesday to the following Thursday (5 portions on the first two days, 8 on the others, constants `FAMILY_FIRST_PORTIONS` and `FAMILY_OTHER_PORTIONS` in `src/ui/index.html`) with the balance rules, and saves the plan. No API key or extra cost: it uses your normal Claude app and the Ruoka connector.

### Recipes panel (Home Assistant)

The panel uses an iOS-style layout: floating glass tabs and back button that blur what scrolls beneath them, translucent cards over a soft colour wash, large titles, capsule buttons, round tick boxes, and light and dark mode that follow Home Assistant's own setting, or the phone's when opened on its own (with reduced motion and transparency respected). On a phone every control is at least 44 px high and no field makes the page zoom in; less used actions (Claude, Kindle) sit under *More*. The colours are shared with Koti and the other home apps through `src/ui/home.css`: change that file in the koti repo first, then copy it here and update the checksum in `src/ui-server.test.ts`.

The Home Assistant app adds a **Recipes** entry to the sidebar (Home Assistant ingress). It lists the saved recipes with search over names, ingredients and tags, tag filter and sorting, shows a recipe with its ingredients scaled to any number of servings, and shows calories and protein per portion with protein-type and vegetable badges (and a protein filter), and lets you rate it, write a review or delete it. A second tab lists the saved **Meal plans**: each opens to the meals (with a link to the recipe), budget and balance status, and the shopping list grouped by aisle with tick boxes that are saved, so the list survives closing the page and works across your phone and computer. The panel is served on its own port (`RUOKA_UI_PORT`, 3002) that is neither published nor proxied by the Funnel, and it only accepts connections from Home Assistant's ingress proxy, so it is reachable only to logged-in Home Assistant users.

## Install as Claude Code plugin

Requires [Bun](https://bun.sh) installed.

```
/plugin marketplace add p18a/mcp-ruoka
/plugin install ruoka@ruoka
```

Dependencies and Playwright browser are installed automatically on first load.

## Deploy to Fly.io

```bash
# Clone and enter the repo
git clone https://github.com/p18a/mcp-ruoka.git
cd mcp-ruoka

# Create fly.toml from example (pick your own app name)
cp fly.example.toml fly.toml
fly launch --no-deploy

# Set OAuth credentials
fly secrets set \
  OAUTH_CLIENT_ID=$(openssl rand -hex 32) \
  OAUTH_CLIENT_SECRET=$(openssl rand -hex 32)

# Deploy
fly deploy
```

Note the client ID and secret — you'll need them to connect.

## Connect via stdio

Runs the server as a subprocess — simplest option for local use.

```bash
git clone https://github.com/p18a/mcp-ruoka.git
cd mcp-ruoka
bun install
```

Then add to your MCP client config:

```json
{
  "mcpServers": {
    "ruoka": {
      "command": "bun",
      "args": ["run", "/path/to/mcp-ruoka/src/index.ts", "--stdio"]
    }
  }
}
```

## Connect via Streamable HTTP

For remote deployments. Deploy first (see above), then point your MCP client at it:

```json
{
  "mcpServers": {
    "ruoka": {
      "type": "streamable-http",
      "url": "https://<your-app>.fly.dev/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

For direct bearer token auth, set `MCP_AUTH_TOKEN` as a Fly secret and use it in the header above. For OAuth, configure `OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET` on both the server and your MCP client.

## Run as a Home Assistant app

`ruoka/` is a Home Assistant app that runs the HTTP server with its own Tailscale node and exposes it through [Tailscale Funnel](https://tailscale.com/kb/1223/funnel), so claude.ai (and the iOS app) can reach it as a custom connector.

1. In the Tailscale admin console: enable HTTPS certificates (DNS page), allow Funnel for your devices (access controls: `nodeAttrs` with `"attr": ["funnel"]`), and create a reusable auth key.
2. In Home Assistant: Settings → Apps → App store → ⋮ → Repositories, add `https://github.com/Jameshooper/mcp-ruoka`, then install **Ruoka MCP**.
3. In the app's Configuration tab set `oauth_client_id` and `oauth_client_secret` (`openssl rand -hex 32` each), `tailscale_auth_key`, and optionally `tailscale_hostname`. Start the app.
4. In claude.ai: Settings → Connectors → Add custom connector, URL `https://<hostname>.<your-tailnet>.ts.net/mcp`, with the OAuth client ID and secret under advanced settings.

The app does not publish port 3001 on the host: only the Funnel (and the ingress panel) reach it. For local-only use skip Funnel and Tailscale settings, add a port mapping for `3001/tcp` under the app's Network tab, set `mcp_auth_token` (`openssl rand -hex 32`) and connect an MCP client that runs on your own machine, e.g. `claude mcp add --transport http ruoka http://<ha-ip>:3001/mcp --header "Authorization: Bearer <token>"`. Claude on iOS and claude.ai custom connectors cannot reach a local address (they connect from Anthropic's servers), so those need the Funnel setup above.

The app builds by cloning this repo at `RUOKA_REF` (a build arg in `ruoka/Dockerfile`); bump `version` in `ruoka/config.yaml` to make Home Assistant rebuild with newer commits. The Home Assistant store entry in use follows the branch `claude/tender-einstein-qhzpmc` rather than `main` (the Supervisor won't drop a store entry while its app is installed, and reinstalling would lose the app's data), so the *Sync the Home Assistant branch* workflow merges `main` into that branch after every push; that branch's Dockerfile clones the branch itself. Don't delete it.

## Local development

```bash
bun install
cp .env.example .env
bun run dev
```

The server runs on `http://localhost:3001/mcp` by default (Streamable HTTP). Pass `--stdio` for stdio transport. In HTTP mode it refuses to start without `OAUTH_CLIENT_ID`/`OAUTH_CLIENT_SECRET` or `MCP_AUTH_TOKEN`; set `ALLOW_NO_AUTH=1` to run it open on your own machine.

`bun test` runs the unit, functional and security tests: retailer response parsing against saved responses (`src/browser/fixtures/`), a whole MCP conversation from ingredient check to rated meal plan with a fake product catalogue, browser tests of the recipe and meal-plan screens (search, filters, servings, ratings, ticking the shopping list, saving a meal, backup and import, the Claude buttons), and a browser test that seeds script-injection payloads into every stored field. The browser tests use Playwright's Chromium, or `RUOKA_TEST_CHROMIUM` / `/opt/pw-browsers/chromium` if that is not installed, and are skipped when no browser can start. Nothing in `bun test` contacts a retailer.

`bun scripts/live-check.ts` calls K-Ruoka, S-Kaupat and Alko once each and reports whether their answers still read correctly; `.github/workflows/live-check.yml` runs it every Monday (and on demand from the Actions tab). It fails only when a response format changed; refusals from GitHub's shared addresses show as warnings. Each run uploads the raw responses it saw, for refreshing the fixtures.

## Environment variables

| Variable | Description |
|---|---|
| `OAUTH_CLIENT_ID` | OAuth client ID (required for claude.ai) |
| `OAUTH_CLIENT_SECRET` | OAuth client secret (required for claude.ai) |
| `MCP_AUTH_TOKEN` | Static bearer token for local clients (alternative to OAuth; refused through Funnel) |
| `PORT` | Server port (default: 3001) |
| `MCP_HOST` | Address the server listens on (default: `0.0.0.0`) |
| `ALLOW_NO_AUTH` | `1` lets the HTTP server run with no credentials (local development only) |
| `RUOKA_PUBLIC_URL` | Public base URL advertised in OAuth discovery (default: taken from the Host header) |
| `MCP_ALLOWED_IPS` | Optional comma-separated addresses or CIDR ranges allowed to use `/mcp`, `/token` and discovery |
| `LOG_LEVEL` | pino log level (default: info) |
| `BROWSER_DATA_DIR` | Persistent browser data directory (default: `.browser-data/`) |
| `RUOKA_KINDLE_PORT` | Port of the home-network listener for the Kindle cookbook and "Open on Kindle" (off when unset; the Home Assistant app uses 3004) |



## Disclaimer

This project is unofficial and not affiliated with K Group, K-Ruoka, S Group, S-Kaupat, or Alko. It accesses publicly available data through their websites. Use responsibly.
