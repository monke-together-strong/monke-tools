# Publish monke-tools and its shared Oxc presets publicly

We chose public npm over GitHub Packages for the shared Oxc presets. The team
controls the matching npm organization, and consumers can install the presets
without registry credentials. npm provenance lets them verify where the
package was built.

We chose MIT for original work across the repository. Licensing only the
presets would leave users of the rest of monke-tools without the same
permission to modify and redistribute it. Third-party material retains its
own license terms.
