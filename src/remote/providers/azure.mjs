/** Remote gate provider: an Azure VM reached through an Azure Bastion native tunnel
 * (`"provider": "azure"`, docs/remote-gate.md "Azure"). A thin preset on the one
 * command-provider machine in ./command.mjs; it runs the `az` CLI. */
export { createAzureProvider as createProvider, createAzureProvider as default, azureOptions } from './command.mjs';
