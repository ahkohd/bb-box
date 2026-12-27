# 156: Linux VM templates disable KVM async page faults

Status: proposed, 27 December 2026. Extends [057](057-linux-boxes-can-be-proxmox-vms-for-their-own-kernel.md). Measurements and lab verification are in [156-results.md](156-results.md).

## Context

A Linux VM box on a Proxmox QEMU host under host memory pressure hit a guest
kernel panic (`Host injected async #PF in kernel mode`) during `ret_from_fork`
-> `schedule_tail` -> `__put_user_4` -> `exc_page_fault` ->
`__kvm_handle_async_pf`.

KVM asynchronous page faults let a guest vCPU schedule another runnable thread
while the host pages in swapped-out guest memory, using shared-memory
`apf_reason.flags` and `HYPERVISOR_CALLBACK_VECTOR`. In the template's Ubuntu
24.04 kernel (`6.8.0`), `__kvm_handle_async_pf()` panics whenever
`apf_reason.flags` is non-zero during a kernel-mode `#PF` outside NMI
(`arch/x86/kernel/kvm.c`). Because the recorded trace did not include `CR2` or
the fault error code, it cannot distinguish a host-injected async `#PF` at
`CPL = 0` from a genuine Copy-on-Write `#PF` in `__put_user_4` misread through
stale `apf_reason.flags`.

The panic was seen once and did not reproduce in a nested Proxmox VE 9 lab
under 180 seconds of fork-heavy and swap-heavy load (306,135 host async page
faults, 48,912 thread clones and 4,790 forks; [156-results.md](156-results.md)).
Disabling the mechanism carries a runtime cost when host memory is short, so we
measured that cost across host memory ratios in the lab before changing the
template.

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
- **Scope of the claim.**
  Because the panic was seen once and not reproduced, `no-kvmapf` removes the
  async `#PF` mechanism named in the stack trace (`MSR_KVM_ASYNC_PF_EN` stays
  `0`, `kvm_async_pf_enabled` stays off and the host never writes
  `apf_reason.flags`), and is not proven to stop that panic.
- **A guest stays halted after a panic.**
  Templates keep `kernel.panic = 0` and do not add `panic=<seconds>` for now.
  Nothing restarts a silent box by itself (decision 155), and an automatic
  restart clears the VGA console trace (the only record of a panic, since
  templates remove `serial0` and carry no crash dump or persistent pstore) while
  hiding the lost processes, tmpfs state and unsynced writes behind a fresh
  boot. Lab measurements for both staying halted and restarting under `panic=10`
  are in [156-results.md](156-results.md).

## Consequences

- **Measured cost (nested Proxmox VE 9 lab, [156-results.md](156-results.md)).**
  When host memory is not short, there is no measurable difference. When host
  memory is short (guest working set 1.33x to 3.01x the host cgroup
  `memory.high` limit), runnable CPU threads that share vCPUs with threads
  waiting for swapped memory run 30% to 37% slower (median 29.5% to 36.6%
  longer across three ratios), because a faulting vCPU halts until the host
  page-in finishes instead of yielding immediately to another runnable thread.
  Total wall time for the swap-hitting workload did not increase because host
  swap I/O latency dominated.
- **Existing templates, pools and boxes.**
  Rebuilding or refreshing the Linux VM templates applies `no-kvmapf` to new
  boxes, rebuilt project images and refreshed warm and spare VMs. Earlier
  running boxes and snapshots keep their existing GRUB configuration until
  updated inside the guest, as documented in
  [setup/proxmox-qemu/README.md](../../setup/proxmox-qemu/README.md).
- **Halting on panic.**
  A panicked guest preserves its panic trace on the VGA console for diagnosis
  and does not silently drop in-memory work behind a reboot, at the cost of
  staying unreachable until stopped, restarted or released.
