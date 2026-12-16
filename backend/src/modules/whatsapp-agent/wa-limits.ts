/** Highest monthly AI budget (USD) KadeHub's super admin can give any business; KadeHub pays for Claude, so this protects the platform. */
export const MAX_MONTHLY_BUDGET_USD = Number(process.env.WA_MAX_MONTHLY_BUDGET_USD || 100);
