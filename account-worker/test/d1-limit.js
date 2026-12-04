// Revision 20: production D1 refuses a statement with more than 100 bound
// parameters. The local D1 stand-ins call this from bind(), so any SQL that
// would exceed the limit fails in every test that reaches it.
export const D1_MAX_BOUND_PARAMETERS = 100;

export function checkBindCount(sql, values) {
  if (values.length > D1_MAX_BOUND_PARAMETERS) {
    throw new Error(`D1 allows at most ${D1_MAX_BOUND_PARAMETERS} bound parameters, got ${values.length}: ${sql.slice(0, 120)}`);
  }
}
