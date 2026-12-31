import { useRef, useState, type ReactNode } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { CommandRow, ListenerAddress } from '@/components/AgentCommand';
import { AGENT_PYTHON_MIN, SECRET_PLACEHOLDER, agentStartCommands, agentStartState, brokerLine } from '@/lib/cardState.mjs';
import { focusContent } from '@/lib/modalFocus';
import type { BrokerStatus, Remote } from '@/lib/types';

const Name = ({ children }: { children: ReactNode }) => <span className="font-mono wrap-anywhere">{children}</span>;

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="flex min-w-0 flex-col gap-2 text-sm text-muted-foreground">
    <h3 className="text-sm font-semibold text-foreground">{title}</h3>
    {children}
  </div>
);

/**
 * How to start a remote's agent, for any time after the one-time command is gone. It is never given
 * the secret. `remoteId` null means closed; it never closes itself.
 */
export function StartAgentDialog({ remoteId, remotes, broker, onClose }: {
  remoteId: string | null;
  remotes: Remote[];
  broker: BrokerStatus | null;
  onClose: () => void;
}) {
  // The text keeps the last id while the dialog animates closed.
  const shown = useRef(remoteId);
  if (remoteId !== null) shown.current = remoteId;
  const id = shown.current ?? '';
  const remote = remotes.find((r) => r.remoteId === id);
  return (
    <Dialog open={remoteId !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      {/* `min-w-0`: a grid child's widest word would otherwise set the column's width at large text sizes. */}
      <DialogContent className="[&>*]:min-w-0" onOpenAutoFocus={focusContent}>
        <DialogHeader>
          <DialogTitle className="pr-8">How to start the agent</DialogTitle>
          <DialogDescription>
            The agent is a small program that lets code-conductor run commands on a Linux machine.
            {agentStartState(remote, broker) !== 'gone' && (
              <>
                {' '}Start it on the machine for remote '<Name>{id}</Name>' when its card says "no agent connected", for
                example after that machine restarts.
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        <Instructions remoteId={id} remote={remote} broker={broker} />
      </DialogContent>
    </Dialog>
  );
}

// Mounted as long as the content is, whatever the state, so a typed address outlives a state change.
function Instructions({ remoteId, remote, broker }: { remoteId: string; remote: Remote | undefined; broker: BrokerStatus | null }) {
  const [dial, setDial] = useState<string | null>(null);
  const state = agentStartState(remote, broker);
  const address = dial ?? broker?.dialDefault ?? '';
  const commands = agentStartCommands({ dial: address, remoteId });
  return (
    <>
      <div role="status" className="min-w-0 text-sm text-muted-foreground">
        {state === 'gone' && <p>This remote is not available any more: it was deleted, or its record cannot be read.</p>}
        {state === 'connected' && <p>An agent is connected to this remote, so there is nothing to start.</p>}
        {state === 'listener-unknown' && (
          <p>This page could not read the state of the agent listener. It keeps checking, and the commands appear here once it can.</p>
        )}
        {state === 'listener-down' && (
          <Alert variant="destructive" role="note">
            <AlertDescription>
              <p className="wrap-anywhere">{brokerLine(broker)?.text}</p>
              <p>No agent can connect until it runs. This page keeps checking, and the commands appear here once it does.</p>
            </AlertDescription>
          </Alert>
        )}
      </div>

      {state === 'ready' && broker && (
        <>
          <Section title="How to get it">
            <p>
              There is nothing to install. The first command below downloads the agent from code-system and starts it.
              The second starts it from a code-system checkout, if the machine has one.
            </p>
            <p>
              The machine needs Linux, Python {AGENT_PYTHON_MIN} or later, and a route to the listener address below.
              The first command also needs curl, the second make.
            </p>
          </Section>
          <Section title="How to run it">
            <p>
              Copy a command and replace all of <Name>{SECRET_PLACEHOLDER}</Name> with the secret saved when this remote
              was created, or when its secret was last replaced. It is the value after <Name>CODE_SYSTEM_AGENT_SECRET=</Name> in
              the command shown then. If you leave the placeholder in, the command stops with an error and starts nothing.
            </p>
            <CommandRow label="Without a checkout" text={commands.curl} />
            <CommandRow label="From inside a code-system checkout" text={commands.checkout} />
            <p>Run this one in the checkout's top folder.</p>
          </Section>
          <Section title="Address">
            <ListenerAddress value={address} onChange={setDial} />
            <p>Both commands use this address. Change it to the one the machine reaches the listener on. It is not stored.</p>
            <p>
              The listener accepts connections on <Name>{broker.address ?? broker.listen}</Name>. If that is a loopback
              address, only programs on the same machine can reach it; <Name>CODE_SYSTEM_AGENT_LISTEN</Name> changes it.
            </p>
          </Section>
          <Section title="Good to know">
            <p>The agent reconnects by itself when the connection drops. Closing its terminal or restarting the machine stops it.</p>
            <p>With a wrong secret it keeps trying, and the card says why it was refused.</p>
          </Section>
          <Section title="Lost the secret?">
            <p>
              It cannot be shown again. On the card, use Edit → Generate new secret, then Save. That disconnects an agent
              using the old secret and switches this remote off. The card then shows a new command.
            </p>
          </Section>
        </>
      )}
    </>
  );
}
