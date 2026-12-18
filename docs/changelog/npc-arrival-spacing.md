# Independent gang arrivals

Arrival geometry previously reused each gang's within-flight index at a shared destination.
Separate gangs therefore received identical points. Large hulls could also overlap within a gang.

NPC arrivals now reserve space in their destination scene. The allocator checks pending arrivals,
present ships and station or gate models, allows 200 metres between hull surfaces, and enlarges a
formation only when its hulls require it. A translated formation keeps its relative arrangement.
Crowding can add approach distance at a gate or station. Reservations expire after two simulation
minutes and disappear with their scene. The search tries at most 256 formation translations.
Authored undock ports retain their original station clearance, since a valid port can sit inside
the station model's coarse bounding sphere. Nearby ships still reserve separate positions.

Ordinary warp plans, gate ingress, direct Living Universe spawns, mission materialization and
predator pursuit share the allocator. Player warp commands keep their existing geometry.
The geometry regression covers twelve independent four-ship gangs at gate, belt and station
distances. The virtual hunt world test also materializes two independent mission flights and
checks their hull clearance in a real disposable scene.

The client view still needs the multi-gang encounter check recorded in issues #154 and #148. Automated
position checks establish server geometry; they do not establish the client's rendered result.
