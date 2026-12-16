/**
 * A refusal the operator can act on (exit 1 at the command line), as opposed to
 * a failure (exit 2). Its own module so the database helpers can raise it
 * without importing the provisioning service.
 */
export class ProvisionRefused extends Error {
  override name = "ProvisionRefused";
}
