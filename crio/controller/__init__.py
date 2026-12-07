"""GC-4 cRIO controller.

One Python program that owns a stand's valves and sensors and decides what
happens to them. GC (the operator station) asks over TCP; this decides.
See docs/crio/ARCHITECTURE.md and docs/crio/PROTOCOL.md.

Standard library only, and Python 3.8 syntax: the version on the cRIO's
NI Linux RT image is not known yet (migration plan task 0.3).
"""

__version__ = "0.1.0"

# The wire protocol version this controller speaks (PROTOCOL.md section 7).
PROTO = 1
