Work on code, data or hardware on another machine, and keep running it from cc. Code System gives a cc project access to a Docker container, an SSH host, or a Linux machine that connects to cc. Each machine's card shows whether cc can reach it now. **Disconnect** makes a machine refuse all commands with one click; **Connect** allows them again.

![Example machine cards. CI runner is disabled, with no agent connected and a Connect button. Workbench is enabled, with an agent connected and a Disconnect button.](images/remotes.light.webp)

## Connect a container, an SSH host or a Linux box

Add a remote and pick its kind: Docker containers, SSH hosts or Agent (dial-in). For a Linux machine cc cannot reach, choose Agent (dial-in): a small program you run on that machine, which connects to Code System. By default it accepts only connections from cc's own machine; set `CODE_SYSTEM_AGENT_LISTEN` to let others in. The card shows the command that starts the program.

![The New remote form with the Kind menu open, listing Docker containers, SSH hosts and Agent (dial-in).](images/add-remote.light.webp)

## Run a project on another machine

In New project, choose the machine as the project's system and target, and give a path there. Connect it first; cc refuses a machine it has never reached. Then its commands and terminals run there.

![The New project dialog for an example project named inventory-sync, with System set to Agent (dial-in) and Target set to workbench, at the path /srv/inventory-sync.](images/new-project.light.webp)

## What it adds to cc

- A **System** page to add, edit, connect and delete machines; a System is how cc reaches one.
- Added machines appear in project dialogs, with terminals.
- Claude sessions can list machines and whether each is reachable. Passwords and key paths are left out.

## Good to know

- **Setup needs.** Install needs Node.js 22.12 or later. Docker and SSH machines need the docker or ssh command on cc's machine; an Agent machine needs Linux with Python 3.9 or later. Target machines need GNU tools, so plain Alpine and macOS do not work.
- **Docker can run as root.** Without plain docker access, Code System uses `sudo -n docker`, which is root-equivalent on cc's machine. Set `CODE_SYSTEM_DOCKER` to `["docker"]` in the plugin's environment to turn that off.
- **No sign-in.** cc has none, and neither does this plugin: anyone who can open cc can add, connect or delete machines, and so control what runs on them.
- **Secrets and traffic are not encrypted.** Passwords and agent secrets are stored unencrypted under `~/.code-system`. Agent traffic is unencrypted too, so keep Agent machines on a trusted network.
- **Nothing carries over between commands.** Each command starts at the project root; a cd, an export or a background job does not survive.
