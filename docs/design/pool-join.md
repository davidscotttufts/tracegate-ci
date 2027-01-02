# Joining the pool: one command, one signed approval

Status: step 2 of the "GitHub collaborators are the pool" plan. Steps: (1) signer keys from
GitHub, (2) this, (3) the pool's home in a GitHub repo, (4) a Git-backed bus.

## The problem

Adding a machine to the pool used to take a cloud grant for the person, a public key sent by
hand, an `allowed_signers` file and a `deploy.json` written by hand, and someone running
`tracegate pool device set` for them. Each step was a chance to get it wrong, and none of them
said whether the person should be in the pool at all.

## The design

**Membership is write access to the pool's store.** When the role store is a GitHub repo
(`"roles": {"store": "git+https://github.com/<owner>/<pool-repo>"}`, the Git store in
`src/role/stores.mjs`), being a collaborator on that repo is being in the pool. Inviting
someone is the owner's one act of trust; removing them ends it.

**`tracegate pool join --capabilities deploy`**, run once on the new machine in a checkout of
a project that uses the pool:

1. When the store is on GitHub, it checks `gh` is signed in and that the account can write the
   pool repo, and says exactly what to ask for if not.
2. With `deploy`, and no deploy config on the machine yet, it writes
   `~/.config/tracegate/deploy.json` from the project's device template
   (`"pool": {"device": {...}}` in `tracegate.config.json`, with `{home}`, `{device}` and
   `{user}` filled in) and prints every command that config will run. It never overwrites a
   deploy config, and nothing reads the template again.
3. It records the device in the pool as **pending**: it has no capability at all. It can't
   be a deploy target, hold a deployer role or gate. The first device of an empty pool is
   active at once, because someone has to start the pool.
4. On a machine with a deploy config, it remembers locally that it joined
   (`<stateDir>/pool-joined.json`).
5. It runs `deploy doctor`, which lists anything still missing.

**`tracegate pool approve <device>`**, by a person, or Approve on the control tower's Pool
panel: it signs the device's admission with the person's SSH key. The signed text names the
device, the capabilities it asked for and when it joined, so an approval never carries over
to a later join or to more capabilities. An agent must not run it (`hooks/lease-guard.mjs`).

## Where the signature is checked: on the device

The pool record is data that anyone who can write the store can edit. So a joined device
does not trust the record's "pending" or "active". Before every deploy it checks its own
entry (`admissionHolds` in `src/deploy/run.mjs`):

- The entry carries an admission signed by one of **this device's** approvers
  (`deployers.approvalSigners`, else `allowedSigners`). On a collaborator's PC, only the
  people they trust can admit it.
- The admission names this device. One copied from another entry fails.
- It grants every capability the entry now claims. Widening the entry needs a new approval.

A record edited to drop "pending" therefore deploys nothing: the device remembers it joined
and finds no valid signature. Devices registered by hand (`pool device set`, which a member
runs) keep today's behaviour.

## Templates and the rule that a commit never chooses its own deploy

`docs/design/deploy-device.md` says deploy settings are machine-local, so the commit being
deployed can't choose its own command. The template doesn't change that. It is copied once,
when a person runs `join`, with every command printed, and the copy is the machine's own file
from then on. A later commit that edits the template changes nothing on machines that have
already joined.

## What is left to the owner

- Creating the pool repo and inviting collaborators.
- The device lists on each project (`tracegate deploy-target set`), as before.
- Cloud deploy grants per project and device, as before.

## Trade-offs

- Anyone with write access to the pool repo can write its refs, including removing a device
  or a target. Signatures still decide what deploys. The record's history allows a restore.
- Role claims (`tracegate role claim deployer:<project>`) see pending devices as having no
  capability, but do not verify the admission signature. That check lives with deploy
  devices, which hold the signer lists.
