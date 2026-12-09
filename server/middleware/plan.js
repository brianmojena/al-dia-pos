const { getDb } = require('../db/database');
const { planOf } = require('../lib/plans');

/**
 * Requiere que el plan de la tienda sea 'enterprise'. Responde 403 si no lo es.
 */
const enterpriseOnly = (message) => async (req, res, next) => {
  try {
    const result = await getDb().execute({
      sql: 'SELECT plan FROM users WHERE id = ?',
      args: [req.userId],
    });
    const row = result.rows[0];
    const plan = row ? row.plan : null;

    if (planOf(plan) !== 'enterprise') {
      return res.status(403).json({
        error: message,
        code: 'PLAN_REQUIRED',
      });
    }
    next();
  } catch (error) {
    next(error);
  }
};

const requireEnterprise = enterpriseOnly('La contabilidad es parte del plan Enterprise');

module.exports = { enterpriseOnly, requireEnterprise };
