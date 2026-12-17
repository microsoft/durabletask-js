## Upcoming

### Fixes

- Reject export job IDs, blob prefixes, and final blob names with a slash-separated
  segment equal to `.` or `..` before upload. Dotted names such as `v1.2` remain valid.
