import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type { ProtectedCapability } from '../../mcp/registration.js';
import type { CheckoutIntentInput, ConsentReceipt, ProjectBinding, Scope } from '../../runtime/project-record.js';
import { withProjectWriter } from '../../runtime/project-writer.js';
import { applyCheckoutJournal, verifyAndActivateCheckoutJournal, type CheckoutEdit, type LocalCheckoutTarget, type LocalCheckoutVerification } from '../checkout-journal.js';

export type CheckoutChildRequest = {
  dataRoot: string;
  root: string;
  binding: ProjectBinding;
  capability: ProtectedCapability;
  scope: Scope;
  consent: ConsentReceipt;
  edit: Omit<CheckoutEdit, 'after'> & { after: string };
  intent: CheckoutIntentInput;
};

const [requestPath, boundary] = process.argv.slice(2) as [string, string];
const { dataRoot, root, binding, capability, scope, consent, edit, intent } = JSON.parse(fs.readFileSync(requestPath, 'utf8')) as CheckoutChildRequest;
const edits: CheckoutEdit[] = [{ ...edit, after: Buffer.from(edit.after, 'base64') }];
const localVerification = (target: LocalCheckoutTarget): LocalCheckoutVerification => ({
  kind: 'local-file', root: target.root, transactionId: target.transactionId, configHash: target.configHash,
});

function terminate(): never {
  process.kill(process.pid, 'SIGKILL');
  throw new Error('fixture termination unexpectedly returned');
}

// Hooks terminate only after a real successful filesystem operation. The
// compiled journal/writer/lock execute in this process on its owned fixture.
if (boundary === 'stage') {
  const open = fs.openSync;
  const close = fs.closeSync;
  let staged: number | undefined;
  fs.openSync = (...args) => {
    const fd = open(...args);
    if (String(args[0]).includes('.detent-checkout-')) staged = fd;
    return fd;
  };
  fs.closeSync = fd => {
    close(fd);
    if (fd === staged) terminate();
  };
}
if (boundary === 'rename') {
  const rename = fs.renameSync;
  fs.renameSync = (source, destination) => {
    rename(source, destination);
    if (String(source).includes('.detent-checkout-')) terminate();
  };
}
syncBuiltinESMExports();

try {
  const result = await withProjectWriter(dataRoot, binding, async writer => {
    if (boundary === 'recover') {
      const saved = writer.read();
      if (!saved?.checkoutIntent) throw new Error('fixture did not reopen a pending intent');
      const checkpointed = applyCheckoutJournal(writer, saved.revision, root, edits, target => localVerification(target));
      const active = await verifyAndActivateCheckoutJournal(writer, checkpointed.revision, root, edits, async target => localVerification(target));
      return { reopened: saved.revision, active: active.revision, transactionId: active.checkoutReceipts[0]!.transactionId };
    }
    if (boundary === 'revoke') return { revokedAt: writer.revoke(1).revokedAt };
    const pending = writer.prepare(null, root, capability, scope, consent, intent);
    if (boundary === 'intent') terminate();
    if (boundary === 'hold') {
      process.stdout.write('holding checkout writer\n');
      await new Promise(resolve => setTimeout(resolve, 12_000));
      throw new Error('fixture holder timed out');
    }
    const written = applyCheckoutJournal(writer, pending.revision, root, edits, target => localVerification(target));
    return verifyAndActivateCheckoutJournal(writer, written.revision, root, edits, async () => {
      if (boundary === 'activation') terminate();
      throw new Error('fixture did not stop at the requested boundary');
    });
  });
  console.log(JSON.stringify(result));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
