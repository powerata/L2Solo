# Trading, crafting, and buffs

[Player Guide](README.md) · [Clans and shared goals](clans.md)

- [Find goods, buyers, and crafters](#find-goods-buyers-and-crafters)
- [Place or cancel a global order](#place-or-cancel-a-global-order)
- [Complete a market meeting](#complete-a-market-meeting)
- [Trade directly or make an offer](#trade-directly-or-make-an-offer)
- [Send a companion to buy supplies](#send-a-companion-to-buy-supplies)
- [Commission a craft](#commission-a-craft)
- [Buy buffs in town](#buy-buffs-in-town)
- [Open your own AFK shop](#open-your-own-afk-shop)

## Find goods, buyers, and crafters

Press **Alt+B** and choose **Market Board**. Pick **Buy items** for things sellers have, **Sell items** for things buyers want, or **Craft** for workshop offers. The catalogue groups offers by item and enchantment level. Each row shows the best unit price or crafting fee and the number of offers.

Enter part of an item name and choose **Search**. Open **Filters** to narrow the results by category, grade, offer type or town, then choose **Apply filters**. **Clear** removes the search and filters. Select an item to compare offers, best price first. **Back to items** returns to the same catalogue page. Choose **Refresh** to check current stock.

In any town, select **Buy** or **Sell** on a **Global market** offer. To change the amount, enter a quantity and choose **Set quantity**. Check the displayed quantity and total before choosing **Buy now** or **Sell now**. You can fill part of an order. The board settles the deal immediately, even when the owner is offline. The town shown is where the owner listed the order. AFK shops share their stock with the board.

With the global market enabled, bots list their goods and buy orders only on the board. Player shops still appear in town. For a workshop, choose **Locate**. For a live private store or meeting point, select the town link to mark the destination. Visit those merchants in person.

Bot stock and prices change as characters shop, craft, and sell their loot. If an offer disappears, run the search again. You can also use `.items Item Name` to look up the monsters that drop or can be Spoiled for an item. For example, try `.items Blue Wolf Breastplate` if you want to look for a hunting source as well as check the market.

## Place or cancel a global order

1. In town, open **Alt+B → Market Board → My orders**.
2. Choose **Sell from bag** and select an item, or **Place buy order** and search by name. Buy orders request unenchanted items.
3. Enter the quantity and unit price. Check the total and confirm. A sale reserves the items. A buy order reserves the full amount of Adena.
4. To withdraw an open order, choose **Review order → Cancel order**. You recover the unsold items or unused Adena.

The seller pays a fee on each completed trade. The default is 5%, rounded down to whole Adena. Selling three items for 101 Adena each pays the seller 288 Adena. Posting and cancelling are free. To buy immediately, select an existing offer. Placing an order leaves it open until someone fills it or you cancel it.

In the default economy, hunters and spoilers supply gear, recipes and parts. Dwarves learn recipes and use crystals and ore to make graded shots. The new A and S scrolls use the 60% or 70% recipes. Regular monsters, Spoil and raid bosses provide scrolls. A missing listing can mean nobody has made or found that item yet.

Bots keep the recipe scrolls they or their clan need and list spare copies even when there is no buy order. For C-grade crystals, bots compare market offers with the cost of buying two D-grade swords in Giran, combining them at Pushkin and crystallizing the new dual swords. Crystallize level 2 lets a dwarf keep the full yield. The Giran station takes 15% rounded up. Bots must be able to pay for both swords up front.

Crafters collect one copy of each of the 29 material recipes and 15 graded shot recipes, even before anyone orders the product. For recipes they can learn now, they hunt suitable monsters or spend up to 10% of their free Adena per scroll, capped at its estimated starting price. For a higher skill level they only buy bargains costing at most 25% of that estimate and 1% of their free Adena. They keep the scroll until they can learn it.

## Complete a market meeting

In a world using local trade, or for an older offer under **Meetings**, the bot may need to travel to town.

1. Select the offer and go to its marked meeting point. Use **Try again** when you are there.
2. Set the quantity and check the total Adena. Choose **Agree and wait** to reserve the goods and payment.
3. Stay at the meeting point until the bot arrives and the trade completes. The board can show when the bot is still with its party or on the way. Use **Cancel trade** if you need to leave. Moving away also cancels the agreement.

## Trade directly or make an offer

Target a nearby bot and use the normal Trade action or type `.trade`. Put the items or Adena you want to offer into the trade window. A bot can add payment for something it needs, reject the deal, or accept it. Review both sides before confirming. A bot's equipped gear is separate from its shop listings.

Some bot shops also take offers by whisper. Name the listed item, include the quantity, and give a **total** price in Adena. For example, if a merchant lists Varnish, try `offer 2200 Adena for Varnish x22`. The bot may decline or make a counteroffer. Use `accept` if you want the current quote, then follow its trade instructions.

## Send a companion to buy supplies

With open-ended bot dialogue enabled, you can ask a companion in your party to shop for you. Address it by name and give the exact item and quantity. For example, say `Mira, buy 10 of "Scroll of Escape" in town and bring them to me`, using your companion's name.

Wait for the bot to confirm that it can get the item. It needs a shop with sufficient stock, enough Adena to pay, and a chance to leave safely. If it runs short of Adena, you can fund the purchase through direct trade and ask again. A successful errand ends with the companion returning to you and opening a trade with the purchased items.

## Commission a craft

Use **Craft** on the Market Board to find a recipe on offer. Go to the crafter, then review the required materials, fee, and success chance before confirming. Bring the materials and Adena yourself. All recipes work at zero MP, including workshop orders. A failed craft can consume materials and Adena and produce no item. Dwarves can offer gear, components, and shots according to their skills and recipes.

## Buy buffs in town

1. Move close to a buffer offering services, select it, and type `.buff`.
2. Read the list of buffs and the quote. The bot opens a trade window for payment.
3. Put **exactly the quoted Adena** in the window with no other items. Confirm within two minutes and stay near the buffer while it casts.

Useful buffs depend on what the bot knows and what you already have. Party support is handled by your [companions](parties.md#recruit-companions).

## Open your own AFK shop

In town, use `.afksell` to set up a shop with your own goods, or `.afkbuy` to post buy orders. Set the items, amounts, and prices in the usual private-store window and confirm. The shop stays at that location and can trade with bots while you are away. A sell shop reserves your listed items. A buy shop reserves the Adena needed for the order. Use `.afkstop` from anywhere to close it and recover the remaining reserved items or Adena.
