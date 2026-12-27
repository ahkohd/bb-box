# 156: Linux VM templates disable KVM async page faults

Status: accepted, 27 December 2026. Extends [057](057-linux-boxes-can-be-proxmox-vms-for-their-own-kernel.md). Measurements and lab verification are in [156-results.md](156-results.md).

## Context

A Linux VM box on a Proxmox QEMU host under host memory pressure hit a guest
kernel panic (`Host injected async #PF in kernel mode`) during `ret_from_fork`
-> `schedule_tail` -> `__put_user_4` -> `exc_page_fault` ->
`__kvm_handle_async_pf`.

KVM asynchronous page faults let a guest virtual CPU schedule another runnable
thread while the host pages in swapped-out guest memory, using shared-memory
`apf_reason.flags` and `HYPERVISOR_CALLBACK_VECTOR`. In the template's Ubuntu
24.04 kernel (`6.8.0`), `__kvm_handle_async_pf()` panics whenever
`apf_reason.flags` is non-zero during a kernel-mode `#PF` outside NMI
(`arch/x86/kernel/kvm.c`). Because the recorded trace did not include `CR2` or
the fault error code, it cannot distinguish a host-injected async `#PF` at
`CPL = 0` from a genuine Copy-on-Write `#PF` in `__put_user_4` misread through
stale `apf_reason.flags`.

The panic was not reproduced: 180 seconds of fork-heavy and swap-heavy load in
a nested Proxmox VE 9 lab generated 306,135 host async page faults, 48,912
thread clones and 4,790 forks without panicking ([156-results.md](156-results.md)).
What is shown is that `no-kvmapf` turns the mechanism off in the guest
(`MSR_KVM_ASYNC_PF_EN` stays `0`, `kvm_async_pf_enabled` stays off and the host
never writes `apf_reason.flags`), not that the panic is prevented.

## Decision

- **Linux VM templates boot with `no-kvmapf`.**
  `setup/proxmox-qemu/linux/customize-vm.sh` writes
  `/etc/default/grub.d/60-bb-box.cfg` to append `no-kvmapf` to
  `GRUB_CMDLINE_LINUX` and runs `update-grub`. The drop-in is idempotent so
  image refreshes ([057](057-linux-boxes-can-be-proxmox-vms-for-their-own-kernel.md))
  can run `customize-vm.sh` again safely, and it survives guest kernel updates
  and `update-grub`. Every Linux VM template built from that script (`linux`,
  `linux-desktop` and `android`) gets it; LXC and Docker are unchanged.
- **Template builds verify the option in a clone.**
  `setup/proxmox-qemu/build-linux.sh` checks that `no-kvmapf` appears as a whole
  word in the linked clone's `/proc/cmdline` and fails the build if it does not.
- **A guest stays halted after a panic.**
  Templates keep `kernel.panic = 0` and do not add `panic=<seconds>`. Nothing
  restarts a silent box by itself (decision 155), and an automatic restart
  clears the VGA console trace (the only record of a panic, since templates
  remove `serial0` and carry no crash dump or persistent pstore) while hiding
  lost processes, tmpfs state and unsynced writes behind a fresh boot.
  When a guest panics, a person sees the box stop answering commands and SSH
  while Proxmox still reports the VM as running, and the kernel panic trace
  stays visible on the VM's VGA console. Bringing the box back follows decision
  155: stop the box, start it again, and where a start fails, stop and start
  again.
- **Turning KVM async page faults back on.**
  - **In one box:** run `sudo rm -f /etc/default/grub.d/60-bb-box.cfg`, run
    `sudo update-grub`, and restart the box (`sudo reboot`). After it comes
    back, check that `grep -w no-kvmapf /proc/cmdline` returns nothing and
    `grep -w HYP /proc/interrupts` shows the hypervisor callback interrupt row
    (with `msr` loaded, `MSR_KVM_ASYNC_PF_EN` at `0x4b564d02` also has bit 0
    set).
  - **For a template:** `setup/proxmox-qemu/build-linux.sh` fails any build
    without `no-kvmapf` in the clone's `/proc/cmdline`, and a refresh
    (`bb box images refresh` or `bb box images build`) runs
    `setup/proxmox-qemu/linux/customize-vm.sh` again, which writes
    `/etc/default/grub.d/60-bb-box.cfg` again. To turn it back on for
    templates, remove the drop-in block from
    `setup/proxmox-qemu/linux/customize-vm.sh` (or replace it with
    `rm -f /etc/default/grub.d/60-bb-box.cfg && update-grub` if refreshing
    existing templates in place), remove the `no-kvmapf` `/proc/cmdline` check
    from `setup/proxmox-qemu/build-linux.sh`, update the matching test in
    `test/proxmox-qemu.test.ts`, and rebuild each template with
    `./build.sh <kind> <vmid> --replace` (or run `bb box images build` after
    removing the drop-in). These steps are also in
    [setup/proxmox-qemu/README.md](../../setup/proxmox-qemu/README.md).

## Consequences

- **Measured cost ([156-results.md](156-results.md)).**
  CPU work that shares virtual CPUs with swapping threads runs 30% to 37%
  longer (median 29.5% to 36.6% longer across three memory ratios), only while
  the host swaps; there is nothing measurable when host memory is not short,
  and total wall time for swap-bound threads did not increase because host swap
  I/O latency dominated. This was measured in a nested Proxmox VE 9 lab by
  limiting the QEMU process with a host cgroup `memory.high` cap across 5
  alternating runs per side at each memory ratio (40 runs total).
- **Existing templates, pools and boxes.**
  Rebuilding or refreshing the Linux VM templates applies `no-kvmapf` to new
  boxes, rebuilt project images and refreshed warm and spare VMs. Earlier
  running boxes and snapshots keep their existing GRUB configuration until
  updated inside the guest, as documented in
  [setup/proxmox-qemu/README.md](../../setup/proxmox-qemu/README.md).
- **Halting on panic.**
  A panicked guest keeps its panic trace on the VGA console for diagnosis and
  does not silently discard in-memory state behind a reboot, at the cost of
  staying unreachable until stopped and started again (or released).
