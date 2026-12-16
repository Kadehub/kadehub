/** Highest monthly AI budget (USD) KadeHub lets any business use; KadeHub pays for Claude, so this protects the platform. */
export const MAX_MONTHLY_BUDGET_USD = Number(process.env.WA_MAX_MONTHLY_BUDGET_USD || 100);

/** A business's own budget limit: what KadeHub set for it on approval, never above the platform limit. */
export const budgetCapFor = (a: { budget_cap_usd: number | null }) =>
  Math.min(MAX_MONTHLY_BUDGET_USD, a.budget_cap_usd ?? MAX_MONTHLY_BUDGET_USD);
