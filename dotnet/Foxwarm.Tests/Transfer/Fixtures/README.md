# Portable Agent compatibility fixtures

`v1.fwagent` is an independently framed sample for `main` with one Session,
an alias, Archive and active history, a Task and note, a paused timer, a
binary file and a notice. The writer test compares against its complete bytes.

`export-v1.fwagent` is the unmodified output of a development build of the
portable exporter in Backup mode. Its header records the build's `writer`
value (`0.11.0`). The source was a disposable installation with a
synthetic Agent `previous`, initialized from an independently framed v1 sample.
It contained `previous/work` (alias `previous/old`, one reply `Saved.`), a
Task with a user note, a paused message timer and `docs/raw` (00 ff 0d 0a).
After starting it, we created an empty `previous/additional` Session, then
exported `previous`. The two Sessions have distinct authorities and only one
has Archive messages. No model or external accounts were used.

Keep these bytes independent of the reader. `PortablePackageTests.Encode`
constructs separate in-memory cases for malformed input and boundary tests.
