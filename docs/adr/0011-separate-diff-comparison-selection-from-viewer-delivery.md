# Separate Diff comparison selection from viewer delivery

Monke selects the Git comparison so changing viewers preserves the Session's
remembered base and the meaning of explicit revisions. The selected viewer
owns rendering and review lifetime. Monke passes the checkout and comparison
to the Monke See CLI and relays its URL, leaving authorization and link
retention with the service that enforces them.

## Consequences

An adapter must reject a comparison it cannot deliver faithfully. Codiff
1.14.0 could parse commit ranges internally while its desktop launcher
rewrote them as ordinary refs. Checking the launcher's capabilities prevents
a successful launch from showing the wrong diff.
