# Wishbook

A dark-mode personal wishlist with product links, photos, and optional anonymous reservations. GitHub Pages serves the app. Once connected, a Cloudflare Worker stores the live wishes and reservations in one database.

## Preview locally

Start the local server from the project folder.

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

Open [the local preview](http://127.0.0.1:8000/) and select **Edit list**. You can remove the sample wishes, edit the title and intro, and add your own items. The local preview uses `wishlist.json` when the app points to a production Worker.

Each wish can have a product link, category, price, note, and photo. For a photo, paste the store's direct HTTPS image URL or choose **Upload a photo**. Uploaded photos are resized and saved with the list. You can also add an image to the repository's `assets/` folder and use a path such as `assets/my-photo.jpg`.

## Create the Cloudflare database

1. Sign in to [Cloudflare](https://dash.cloudflare.com/) with a free account and make sure Node.js is installed.
2. From the project folder in Terminal, sign in through Wrangler and deploy the Worker.

   ```sh
   npx wrangler@4 login
   npx wrangler@4 deploy --config cloudflare/wrangler.toml
   ```

   Wrangler provisions the Worker's SQLite storage during deployment. The app initializes its tables on the first request. Copy the Worker URL printed at the end, such as `https://wishbook.your-subdomain.workers.dev`.

3. Generate a random 64-character owner key and save it in your password manager. You can use `openssl rand -hex 32` to generate one. Run the command below and paste the key when Wrangler prompts for the secret value. Use the same key to start editor sign-in.

   ```sh
   npx wrangler@4 secret put WISHBOOK_OWNER_KEY --config cloudflare/wrangler.toml
   ```

[Cloudflare Durable Objects setup](https://developers.cloudflare.com/durable-objects/get-started/) · [Workers Free plan limits](https://developers.cloudflare.com/durable-objects/platform/pricing/)

## Connect the app and publish on GitHub Pages

1. In `index.html`, put the Worker URL into the `wishbook-api` meta tag.

   ```html
   <meta name="wishbook-api" content="https://wishbook.your-subdomain.workers.dev">
   ```

2. Put the project files on the `main` branch of [the wishlist repository](https://github.com/yaroslavhoretskyi/wishlist). Include the `assets/` folder and the empty `.nojekyll` file. If you use a different Pages domain, set `SITE_ORIGIN` in `cloudflare/wrangler.toml` to that domain's origin and redeploy the Worker.
3. In the repository, go to **Settings → Pages**. Under **Source**, select **Deploy from a branch**, then choose **main** and **/(root)**, and save.
4. Open [the wishlist editor](https://yaroslavhoretskyi.github.io/wishlist/?edit=1) and follow the owner sign-in steps below. Add your items and select **Publish changes**. Share the public link using **Share wishlist**.

[GitHub Pages publishing instructions](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

## Set up Google Authenticator

1. Open the editor, enter your owner key, and select **Continue**.
2. In Google Authenticator, add an account and scan the QR code shown by Wishbook. If the editor is open on your phone, use **Use a setup key** and enter the key as a time-based account instead.
3. Enter the six-digit code and select **Connect authenticator**. Future sign-ins ask for your owner key followed by a fresh code.

Select **Lock editor** to sign out. Reloading the editor also locks it. If you just used a code, wait for the next one before signing in again.

If you lose access to the authenticator, sign in to Cloudflare and replace `WISHBOOK_OWNER_KEY` with a new random value using the secret command above. The new owner key starts a fresh authenticator setup and invalidates the prior sessions.

## Edit the list and reserve gifts

Draft changes are saved in the current browser profile and site address. **Publish changes** sends the current draft to Cloudflare. **Export JSON** downloads a backup.

To import a wish, open **Add a wish**, paste the product URL, and select **Fill from link**. Wishbook uses the product details the store makes available, including the selected Shopify variant when the link identifies one. Review the details and choose **Save wish**. You can fill in missing details or use your own photo.

When an Amazon Canada listing shows a regular offer and a Prime offer, Wishbook imports the regular price.

Anyone who can open the public page can reserve an available gift. The first reservation wins, everyone sees the reserved status, and the person who reserved it can release it from the same browser. The page asks for no names or accounts.

When a gift arrives, select **Mark received** on its card in the editor and **Publish changes**. With Cloudflare connected, the gift stays in your editor and disappears from the shared wishlist. To bring it back, select **Move back to wishlist** and publish again.

You can run Wishbook with GitHub Pages alone by leaving the API URL empty. In that mode, update the public list by downloading `wishlist.json` with **Export for GitHub** and replacing the file in the repository.

The setup QR is rendered in the browser with [uqr 0.1.2](https://github.com/unjs/uqr). The [MIT license](vendor/uqr-LICENSE.txt) is included in the project.
