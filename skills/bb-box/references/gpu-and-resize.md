# Resizing, GPUs and Docker volumes

- A box can change size after it is made with `box_resize`, where its
  provider can: box_list says per kind what changes live and what needs a
  restart (061). Parts you leave out stay as they are, and the disk only
  grows. A live change keeps everything in the box running, so you can
  resize the box your thread runs on. A change that needs a restart ends
  everything running in the box: BB Box makes it only with `restart: true`,
  never for the box your thread runs on, and not while a person holds the
  desktop or a thread works on the box. `check: true` says what would
  change first. A live shrink of memory below what the box uses is refused.
  BB counts a machine's processors only when its daemon connects, and sets
  its automatic thread limit from them. After a live change of cores,
  BB Box restarts BB's daemon on the box when no thread works there and
  no BB terminal is open there;
  otherwise its answer says how to set the limit by hand.
- A `linux` or `linux-desktop` box on x86_64 can have an NVIDIA card, where
  its provider has cards. `gpu` takes `none`, `shared`, one card other
  boxes may share, or `whole`, a card to itself, where its provider has
  whole cards on. Left out, the box gets its kind's GPU when not asked for,
  which `box_list` gives: shared for `linux-desktop` and none for `linux`
  unless the user changed it. `box_list` says which providers have cards,
  the room on each card and whether whole cards are on.
- In a box with a GPU, `nvidia-smi -L` lists the card; on Docker it lists
  every card, and `nvidia-smi -i "$NVIDIA_VISIBLE_DEVICES"` shows the box's
  own. CUDA sees the box's card as device 0. The box has NVIDIA's driver
  libraries but not the CUDA toolkit: PyTorch's wheels bring their own
  CUDA. Never install NVIDIA's driver packages from apt. A shared card has
  no memory fence, so keep within the memory `nvidia-smi` shows free; a
  PyTorch process takes about 650 MiB before it allocates anything.
- When no card can take a box, the refusal names the boxes on each card.
  A box with `gpu: none` needs no card. Never release, stop or resize
  another thread's box to free a card.
- `box_resize` changes a box's GPU. With `check: true` it says what would
  change, and `restart: true` lets it restart the box where adding or
  taking away a GPU needs a restart, on Proxmox LXC. Shared to whole card
  and back are live where no other box runs on the card. On Docker only
  that switch is possible. `box_fork`
  gives a fork no GPU unless asked, and only a desktop's fork can have one.
- After the host's NVIDIA driver changes, `nvidia-smi` in an older box says
  "Driver/library version mismatch". `bb box gpu update <box>`, which a
  person runs, updates the box's userspace, and restarts the box.
- Docker boxes keep their Docker data in a volume labelled for the box and install. A failed removal is reported. Maintenance retries removal after the container has gone, leaving live boxes and boxes being made alone.
  A held volume does not stop other maintenance. A volume a killed restore's copy made again has no labels: BB Box removes it by its own note of the copy, retries each maintenance run until it goes, and the doctor names it after 3 failed tries.
