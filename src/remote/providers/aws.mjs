/** Remote gate provider: an EC2 instance reached through SSM Session Manager port
 * forwarding (`"provider": "aws"`, docs/remote-gate.md "Amazon EC2"). A thin preset
 * on the one command-provider machine in ./command.mjs; it runs the `aws` CLI. */
export { createAwsProvider as createProvider, createAwsProvider as default, awsOptions } from './command.mjs';
