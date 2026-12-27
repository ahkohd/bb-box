# 156. Results

Measured in a nested Proxmox VE 9 lab inside a dedicated Linux VM box (AMD Ryzen Threadripper PRO 9975WX, 8 allocated vCPUs, 24 GiB RAM, 150 GiB disk with a 16 GiB host swapfile, Ubuntu 24.04 with L1 kernel `6.8.0-163-generic` and `kvm_amd` nested paging). Proxmox VE 9.3.1 (`pve-manager 9.3.1`, `pve-qemu-kvm 11.1.3-7`, `qemu-server 9.2.26`, `pve-cluster 9.1.18`) ran inside a privileged Debian trixie container with systemd. Every L2 guest VM was built with `setup/proxmox-qemu/build.sh linux` (Ubuntu 24.04, L2 kernel `6.8.0-155-generic`, `cpu: host`, 4 vCPUs, 4096 MiB RAM, `balloon: 4096`). All timing measurements are nested KVM measurements.

## Guest kernel source analysis

Inspected the Ubuntu `6.8.0-163-generic` source (`linux-source-6.8.0`, matching the live Linux VM guest line) and upstream Linux `6.17` host KVM (`arch/x86/kvm/x86.c`).

### Conditions that reach "Host injected async #PF in kernel mode"

1. The guest booted without `no-kvmapf` (`kvmapf = 1`, `arch/x86/kernel/kvm.c:49-57`) and KVM exposed `KVM_FEATURE_ASYNC_PF_INT`. `kvm_guest_init()` (`arch/x86/kernel/kvm.c:862-865`) enables the static key `kvm_async_pf_enabled` and installs `asm_sysvec_kvm_asyncpf_interrupt` on `HYPERVISOR_CALLBACK_VECTOR` (`0xf3`). `kvm_guest_cpu_init()` (`arch/x86/kernel/kvm.c:376-394`) writes `MSR_KVM_ASYNC_PF_INT` (`0x4b564d06`) and `MSR_KVM_ASYNC_PF_EN` (`0x4b564d02`) with `KVM_ASYNC_PF_ENABLED | KVM_ASYNC_PF_DELIVERY_AS_INT` (plus `KVM_ASYNC_PF_DELIVERY_AS_PF_VMEXIT` when advertised, never `KVM_ASYNC_PF_SEND_ALWAYS`), and sets per-CPU `async_pf_enabled = true`.
2. A `#PF` exception enters `exc_page_fault()` (`arch/x86/mm/fault.c:1502`), which calls `kvm_handle_async_pf(regs, (u32)address)` (`arch/x86/include/asm/kvm_para.h:133-139`) before `handle_page_fault()`.
3. `kvm_apf_reason_pending()` (`arch/x86/kernel/kvm.c:257-261`) returns true because both per-CPU `async_pf_enabled` and shared-memory `apf_reason.flags` (`struct kvm_vcpu_pv_apf_data.flags`) are non-zero.
4. `!user_mode(regs)` is true (`arch/x86/kernel/kvm.c:281`), meaning the `#PF` interrupted kernel mode (`CPL = 0`).
5. `!in_nmi()` is true (`arch/x86/kernel/kvm.c:282-286`). The kernel then calls `panic("Host injected async #PF in kernel mode\n")`.

With `no-kvmapf`, `parse_no_kvmapf()` sets `kvmapf = 0`. `kvm_guest_init()` never enables `kvm_async_pf_enabled` and never allocates the callback gate; `kvm_guest_cpu_init()` never writes `MSR_KVM_ASYNC_PF_EN` or `MSR_KVM_ASYNC_PF_INT` and leaves `async_pf_enabled = false`. The guest static branch stays patched out (`kvm_handle_async_pf()` returns `false` unconditionally) and the host sees `kvm_pv_async_pf_enabled(vcpu) == false`, so it never writes `apf_reason.flags` and never injects an async `#PF`.

### Issue #1782 stack trace: real async #PF versus stale flags

In issue #1782's trace (`ret_from_fork` -> `schedule_tail` -> `__put_user_4` -> `asm_exc_page_fault` -> `exc_page_fault` -> `__kvm_handle_async_pf`):

- `schedule_tail()` (`kernel/sched/core.c:5332-5351`) runs in kernel mode (`CPL = 0`, `IF = 1`, outside NMI) as a newly forked or cloned task starts, and calls `put_user(task_pid_vnr(current), current->set_child_tid)` (line 5348), which executes `movl %eax, (%_ASM_CX)` inside `__put_user_4` (`arch/x86/lib/putuser.S:85-92`).
- After `fork()`, `set_child_tid` typically lies on a read-only Copy-on-Write user page, so `__put_user_4` routinely raises a genuine synchronous kernel-mode `#PF`.
- On a conforming host, `kvm_can_deliver_async_pf()` (`arch/x86/kvm/x86.c:13372-13396` in Linux 6.17; `13426-13450` in Linux 6.8) rejects paravirtualised delivery at `CPL = 0` because the guest leaves `KVM_ASYNC_PF_SEND_ALWAYS` clear (`!vcpu->arch.apf.send_always && !kvm_x86_call(get_cpl)(vcpu)` returns `false`). A host-swapped page hit during `__put_user_4` therefore takes the `KVM_REQ_APF_HALT` branch (`arch/x86/kvm/x86.c:13442` in 6.17), writing nothing to `apf_reason.flags` and injecting no `#PF`.
- However, `__kvm_handle_async_pf()` cannot tell a host-injected async `#PF` from a genuine hardware `#PF` except by reading `apf_reason.flags`. On the host, `kvm_arch_async_page_not_present()` writes `apf_reason.flags = KVM_PV_REASON_PAGE_NOT_PRESENT` via `apf_put_user_notpresent()` (`arch/x86/kvm/x86.c:13424` in 6.17) before `kvm_inject_page_fault()` queues the exception for VMENTRY; on the guest, `apf_reason.flags` is cleared only by `kvm_read_and_reset_apf_flags()` (`arch/x86/kernel/kvm.c:244-254`, called in the `user_mode(regs)` branch and in nested L1 exit handlers). If an earlier write to `apf_reason.flags` was never cleared before a real `#PF` in `__put_user_4` (for instance, if a queued exception was cleared or lost before guest `#PF` entry), `__kvm_handle_async_pf()` misclassifies the real CoW `#PF` as a kernel-mode async `#PF` and panics.
- Because the recorded trace does not include `CR2` (async PF token versus user `set_child_tid` address) or the `#PF` error code (`0` for an injected async `#PF` versus `0x3` for a kernel write to a present read-only user page), the trace alone cannot distinguish a real host injection bug at `CPL = 0` from a real `#PF` misread through stale `apf_reason.flags`. What is shown below is that `no-kvmapf` leaves the async `#PF` mechanism off in the guest (`MSR_KVM_ASYNC_PF_EN` reads `0`, `kvm_async_pf_enabled` stays off and the host does not write `apf_reason.flags`).

## Observable state with and without `no-kvmapf`

Measured on L2 VM clones (4 vCPUs, 4096 MiB RAM, Ubuntu 24.04, kernel `6.8.0-155-generic`) while touching 1500 MiB of anonymous memory under a 600 MiB host cgroup `memory.high` limit:

| Observable | Default (async #PF on) | With `no-kvmapf` |
| --- | --- | --- |
| Guest `/proc/cmdline` | `... ro console=tty1 console=ttyS0` | `... ro no-kvmapf console=tty1 console=ttyS0` |
| Guest `MSR_KVM_ASYNC_PF_EN` (`0x4b564d02`, sampled once per vCPU) | `0x000000017bc370cd` (`en=1`, `send_always=0`, `vmexit=1`, `int=1`) | `0x0000000000000000` (all bits 0) |
| Guest `MSR_KVM_ASYNC_PF_INT` (`0x4b564d06`, sampled once per vCPU) | `0xf3` (`HYPERVISOR_CALLBACK_VECTOR`) | `0x0` |
| Guest `dmesg` at default log level | No `setup async PF` line (`arch/x86/kernel/kvm.c:393` uses `pr_debug`, not `pr_info`) | No `setup async PF` line |
| Guest `/proc/interrupts` `HYP:` row | `1 1 1 1` at boot; `+47,272` during 1.5 GiB touch under 600 MiB `memory.high` | Row absent (0 hypervisor callback interrupts during 63,477 host major faults) |
| Host `/sys/kernel/debug/kvm/pf_guest` during swap workload | Counts injected page faults of any kind (35,860 to 75,997 across benchmark runs, tracking user-mode async `#PF` injections closely here) | `0` across all swap workloads |
| Host `kvm:kvm_async_pf_not_present` tracepoint | Fires (`47,349` events in 1.5 GiB squeeze); not a count of guest injections | Still fires (`57,266` events in 1.5 GiB squeeze) because `arch/x86/kvm/x86.c:13474` emits the tracepoint before `kvm_can_deliver_async_pf()` falls back to `KVM_REQ_APF_HALT`; not a count of guest injections (no guest RAM write, no `#PF` or `HYP` IRQ injected) |

## Swap-pressure panic reproduction attempt

Ran a fork-heavy and thread-clone-heavy workload (`fork_swap_stress`: 4 random page-touching threads across 2048 MiB anonymous memory, 2 `pthread_create`/`clone(CLONE_CHILD_SETTID)` worker threads, and 2 `fork()` worker threads touching parent Copy-on-Write pages) for 180 seconds in a baseline L2 VM (`no-kvmapf` off, 4 vCPUs, 4096 MiB RAM) with the QEMU cgroup squeezed to `memory.high = 800 MiB`:

- Completed work: 251,602 random page touches, 48,912 thread clones, 4,790 forks (`rc = 0`, VM remained running).
- Host paging and KVM events: 316,077 cgroup `pgmajfault`, 355,334 host `pswpin`, 824,138 host `pswpout`, 691,736 `kvm_try_async_get_page`, 306,135 `kvm_async_pf_not_present` / `kvm_async_pf_ready` / `kvm_async_pf_completed` host tracepoint events, 385,600 `kvm_async_pf_repeated_fault`, and 16,546 guest `HYP` wake interrupts.
- **Outcome:** the panic did not reproduce in this nested lab (note that the L1 hypervisor ran kernel `6.8.0-163-generic`, whereas the single production incident occurred on a bare-metal host running `6.17.13-2-pve`, whose memory state at the exact time of the panic is not known and which was swapping when inspected later).

## Cost of `no-kvmapf`

### Method

Two identical linked clones of the Linux template (4 vCPUs, 4096 MiB RAM, `balloon: 4096`, `cpu: host`, Ubuntu 24.04 kernel `6.8.0-155-generic`) ran one at a time in alternating order (A, B, A, B, A, B, A, B, A, B; 5 runs per side per memory ratio, 40 runs total). Each VM was stopped between trials so host RAM and swap cleared completely, and `MSR_KVM_ASYNC_PF_EN` bit 0 was sampled per vCPU at the start of every run (`1` for default, `0` for `no-kvmapf`).

Workload (`apf_bench`, compiled with `gcc -O2 -pthread`):
1. Untimed setup: allocate and dirty `2048 MiB` of anonymous memory (under `memory.high`, excess spills into host swap during setup).
2. Timed concurrent phase on 4 vCPUs: 4 memory threads each performing 25,000 pseudo-random 4 KiB read-modify-writes on disjoint 512 MiB slices (100,000 total ops), running simultaneously with 4 CPU-bound threads each executing 1,200,000,000 xorshift64 rounds (4,800,000,000 total rounds). Every one of the 40 runs reported `errors=0` and identical checksums (`cchk=26bde261ca4ee139`, `mchk=bab345fc63fd4f54`).

### Results (median, min to max across 5 alternating runs per side, nested KVM)

| Host cgroup `memory.high` (WS/host ratio) | Mode | Total wall ms | Mem threads ms | Concurrent CPU threads ms | Cgroup `pgmajfault` | Host `pswpin` | Guest `HYP` IRQs | Host `pf_guest` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `max` (24 GiB host, 0.09x, no pressure) | Default (`apf=1`) | 2418.5 (2372.0 to 2554.7) | 5.2 (2.1 to 23.3) | 2416.5 (2371.5 to 2553.6) | 0 (0 to 0) | 0 (0 to 0) | 0 (0 to 0) | 0 (0 to 0) |
| `max` (24 GiB host, 0.09x, no pressure) | `no-kvmapf` (`apf=0`) | 2522.4 (2325.5 to 2830.1) | 4.5 (1.2 to 17.7) | 2518.3 (2322.8 to 2829.0) | 0 (0 to 0) | 0 (0 to 0) | 0 (0 to 0) | 0 (0 to 0) |
| `1536 MiB` (1.33x) | Default (`apf=1`) | 10835.3 (7641.3 to 20458.6) | 10833.0 (7633.9 to 20434.5) | 3488.7 (2774.3 to 3630.8) | 43706 (40951 to 45946) | 52829 (49229 to 63331) | 36088 (35841 to 39061) | 36111 (35860 to 39079) |
| `1536 MiB` (1.33x) | `no-kvmapf` (`apf=0`) | 10022.3 (6439.0 to 13170.0) | 10005.1 (5833.8 to 13163.5) | 4764.4 (4347.2 to 5496.7) | 42981 (41591 to 45215) | 55277 (48756 to 58520) | 0 (0 to 0) | 0 (0 to 0) |
| `1024 MiB` (2.00x) | Default (`apf=1`) | 9645.2 (7158.8 to 11028.4) | 9602.7 (7144.4 to 10998.4) | 3963.8 (3341.8 to 4616.9) | 70201 (65097 to 72105) | 87923 (77915 to 90745) | 58201 (57632 to 59272) | 58212 (57661 to 59294) |
| `1024 MiB` (2.00x) | `no-kvmapf` (`apf=0`) | 8968.6 (8034.1 to 15900.3) | 8956.7 (8000.9 to 15865.1) | 5222.9 (4822.6 to 6171.8) | 68191 (64690 to 71753) | 83541 (79693 to 88960) | 0 (0 to 0) | 0 (0 to 0) |
| `680 MiB` (3.01x) | Default (`apf=1`) | 8827.3 (7416.2 to 9771.7) | 8791.2 (7367.5 to 9751.0) | 4688.6 (3450.4 to 5778.4) | 84835 (83440 to 86631) | 101307 (97787 to 105291) | 74512 (73829 to 75967) | 74541 (73854 to 75997) |
| `680 MiB` (3.01x) | `no-kvmapf` (`apf=0`) | 7983.4 (7292.0 to 9700.4) | 7967.0 (7280.3 to 9677.2) | 6073.5 (5330.1 to 6443.8) | 85870 (83079 to 88075) | 101575 (98988 to 106944) | 0 (0 to 0) | 0 (0 to 0) |

### Verdict and explanation

- **When host memory is not short (`max`, 0 swap-ins):** no clear difference in this workload; ranges overlap (`2372.0 to 2554.7 ms` versus `2325.5 to 2830.1 ms`).
- **When host memory is short (1.33x to 3.01x):**
  - **Concurrent runnable CPU threads sharing vCPUs with swapping threads:** slower with `no-kvmapf` by **+36.6%** at 1.33x (`3488.7` -> `4764.4 ms`, non-overlapping ranges), **+31.8%** at 2.00x (`3963.8` -> `5222.9 ms`, non-overlapping ranges), and **+29.5%** at 3.01x (`4688.6` -> `6073.5 ms`). With async #PF off, a vCPU hitting a host-swapped page stalls in `KVM_REQ_APF_HALT` until the page arrives or a timer tick wakes it, instead of yielding immediately to another runnable guest thread.
  - **Total wall time and swap-hitting threads (`total_ms`, `mem_ms`):** no clear difference in this workload (ranges overlap across all three ratios). A likely explanation is that host swap I/O latency on the nested virtual disk (observed via `vmstat` at roughly 37 MiB/s, 8,000 to 11,000 4 KiB page-ins per second) dominated both sides, while async #PF added `#PF` injection, guest context-switch and `HYP` wake-IRQ overhead on faulted pages.

## New template verification in the nested Proxmox VE 9 lab

Built and replaced the Linux template with the updated `setup/proxmox-qemu/linux/customize-vm.sh` and `setup/proxmox-qemu/build-linux.sh` via `build.sh linux <vmid> --replace`:

- Build log confirmed in the linked clone: `the clone's kernel command line disables KVM async page faults (no-kvmapf)`, root grown to 19 GiB on a 20 GiB disk, all `bb-box-check-headless` checks `ok`, nested KVM working, hibernate in 1682 ms, resume in 1864 ms, template replaced cleanly (`exit 0`).
- Cloned the new template into a fresh 4-vCPU, 4096 MiB VM and verified:
  - `/proc/cmdline` contained `no-kvmapf`.
  - `MSR_KVM_ASYNC_PF_EN` (`0x4b564d02`) sampled `0x0000000000000000` and `MSR_KVM_ASYNC_PF_INT` (`0x4b564d06`) sampled `0x0` on all 4 vCPUs.
  - `/proc/interrupts` had no `HYP:` row.
  - Running `update-grub`, running `/etc/kernel/postinst.d/zz-update-grub 6.8.0-155-generic /boot/vmlinuz-6.8.0-155-generic`, and running `customize-vm.sh` a second time (simulating decision 057's refresh) all succeeded and left exactly one `no-kvmapf` on every normal and recovery entry in `/boot/grub/grub.cfg`, surviving reboot.
  - Under a 600 MiB host cgroup `memory.high` squeeze, touching 1500 MiB and running 200 forks completed cleanly (`verify_ok`, 1814 MiB host swap, 58,659 cgroup `pgmajfault`, `HYP = 0`, host `pf_guest = 0`).
- Verified the one-box steps to turn KVM async page faults back on in a fresh clone of the new template: before removal, `/proc/cmdline` held `no-kvmapf`, `/proc/interrupts` had no `HYP:` row, and `MSR_KVM_ASYNC_PF_EN` / `MSR_KVM_ASYNC_PF_INT` sampled `0x0` on every virtual CPU. Running `sudo rm -f /etc/default/grub.d/60-bb-box.cfg`, `sudo update-grub` and `sudo reboot` removed `no-kvmapf` from `/proc/cmdline` (`grep -w no-kvmapf /proc/cmdline` exited 1), restored `HYP: 1 1 Hypervisor callback interrupts` in `/proc/interrupts`, and restored `MSR_KVM_ASYNC_PF_EN` (`0x000000017bc370cd` / `0x000000017bd370cd`, bit 0 set) and `MSR_KVM_ASYNC_PF_INT` (`0xf3`).

## Restart after a panic

Observed in Linux VM guests (`6.8.0-155-generic` and `6.8.0-163-generic`), tested with real `sysrq c` panics on clones of the new template in the nested Proxmox VE 9 lab (both with the template default `kernel.panic = 0` and with `panic=10`), and checked against `setup/proxmox-qemu/linux/boot.sh`, `setup/proxmox-lxc/template/guest/customize-base.sh`, `src/core/reach.ts`, `src/plugin/setup.ts` and `src/plugin/enrol.ts`. Each claim below is marked **(run)** if verified in a live guest or **(read)** if verified only by reading code.

- **Current template defaults (run):** `kernel.panic = 0` (halts indefinitely on panic) and `kernel.panic_on_oops = 0` (an oops kills only the faulting task). `build-linux.sh` removes `serial0` before templating and installs no `kdump`, `kexec` or persistent pstore backend **(read; also confirmed on the built template config)**, so the VGA console (`tty1`) is the only record of a panic.
- **Default halt-on-panic proof on a clone of the new template (run):** booted an unmodified linked clone of the new template (`ro no-kvmapf console=tty1 console=ttyS0`, `kernel.panic = 0`, `kernel.panic_on_oops = 0`) and triggered `echo c >/proc/sysrq-trigger`. Five seconds after the trigger, SSH was unreachable and the `720x400` VGA screendump showed the panic trace (`32,280` pixels changed from the login prompt; non-black pixels rose from `18,655` to `23,277`). Roughly 155 seconds after the trigger (`2m48s` QEMU process uptime), the same QEMU PID was still alive, `qm status` still reported `status: running`, SSH remained unreachable, and the VGA screendump still held the panic trace (only `18` cursor pixels changed between 5 s and 155 s), confirming the guest halted and stayed halted.
- **Live `panic=10` panic test (`sysrq c` on a 2-vCPU, 4096 MiB clone of the new template):** configured `panic=10` in GRUB, armed `bb-box-identity`, enabled a mock user service matching `bb-host-daemon-*.service` (using the real `/etc/systemd/user/bb-host-daemon-.service.d/10-bb-box-identity.conf` drop-in and `/etc/tmpfiles.d/bb-box.conf` cleanup rule), created stale `daemon.lock.lock` and `install-daemon.pid`, a background process (`sleep 99999`), `/run/panic-test-tmpfs`, a synced file and an unsynced file, then triggered `echo c >/proc/sysrq-trigger`:
  - **Guest reboots and answers SSH again (run):** the guest waited 10 s, rebooted into a new `boot_id`, and answered SSH again in `27.3 s` total (nested KVM, 10 s panic delay plus roughly 17.3 s boot) with the same ED25519 host key.
  - **IPv4 address and default route return (run):** `bb-box-boot.service` re-applied the static IPv4 address and default route from the SMBIOS serial automatically.
  - **Box identity stays intact (run):** `bb-box-identity.service` came up `active` with `boot=kept` and `marker=matches`, preserving box identity across the reboot.
  - **Stale daemon lock cleanup and user unit startup (run):** `/etc/tmpfiles.d/bb-box.conf` (decision 017) removed both `daemon.lock.lock` and `install-daemon.pid` before the user manager started (`pre_lock=absent` and `pre_pid=absent` on daemon start). Systemd linger (`user@1000.service`) started the enabled `bb-host-daemon-*.service` unit automatically, its `ExecStartPre=/usr/local/sbin/bb-box-identity wait %n` exited `0`, and the unit became `active` within 1 s of SSH answering.
  - **Live BB server reconnection (read):** the lab used a mock unit rather than the real BB host daemon connected to a BB server. From code inspection, the real daemon reconnects on startup, and `Enrolment.sweep()` (`src/plugin/enrol.ts`) reconnects any ready enrolled box whose BB machine is disconnected.
  - **Reach check and env file refresh (read):** if a command failed while the VM was rebooting, `ReachCheck` (`src/core/reach.ts` and `src/plugin/setup.ts`) re-probes at 1, 5 and 15 minutes (or clears on the next answering command) and refreshes `~/.config/bb-box/env` (which persists on disk).
  - **Lost in-memory state, unsynced writes and panic output (run):** the background process (`sleep 99999`), `/run/panic-test-tmpfs` and the unsynced file written right before `sysrq c` were all gone after reboot, while the synced file survived. The previous boot's disk journal (`journalctl -b -1 -k`) held zero panic or `sysrq` lines (`user-1000.journal` also reported an unclean shutdown and was rotated). QEMU VGA screendumps (`720x400`) captured 4 s after the trigger showed the panic screen (`30,727` pixels changed from the login prompt; non-black pixels rose from `18,580` to `23,593`), and a screendump after reboot showed the screen overwritten back to the login prompt (`31,940` pixels changed; `18,531` non-black pixels), leaving no serial or crash dump copy of the trace.
  - **Docker containers (read):** `bb-box-docker-containers.service` starts Docker at boot when `/var/lib/docker/containers` is non-empty, so containers with restart policies come back while containers without them stay stopped.
