# berthbook

Take berth bookings for a small marina and export them for the office.

```sh
berthbook book A4 "Sea Otter" 2027-05-01 2027-05-04
berthbook cancel b-12
berthbook export bookings.csv
```

Bookings are stored in one JSON file, `berthbook.json` by default. Set `BERTHBOOK_FILE` to use another.

A cancelled booking stays in the file with the refund that was paid.
