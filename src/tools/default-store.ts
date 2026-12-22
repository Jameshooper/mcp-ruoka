// Offers from other shops are listed too, so the pricing tools say themselves where to price
export function pricingStoreNote(): string {
	const id = process.env.RUOKA_DEFAULT_STORE_ID;
	if (!id) return "";
	const name = process.env.RUOKA_DEFAULT_STORE_NAME;
	return ` Always price at the user's main shop${name ? `, ${name}` : ""} (chain s-kaupat, storeId ${id}), unless the user names another store for this request. A better offer elsewhere is a tip, not a reason to price there.`;
}
