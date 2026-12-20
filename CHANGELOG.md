# Changelog

## 0.8.0
- **Log files moved to their own extension, [Flat Log Viewer](https://github.com/Imudaypamu/flat-log-viewer).** It keeps everything log mode did: level colours, F8 to the next error, timeline, insights, patterns, known problems and Informatica, Spark and Python formats. Flat Table Viewer now focuses on CSV, TSV, fixed-width, Parquet, JSON and JSON Lines tables
- Removed: the **Open as Log** command, the **Log File Viewer** editor and the Table / Log switch
- If you used log mode before, a one-time notice offers to install Flat Log Viewer
- New icon

## 0.7.1
- Credits: the viewer's status bar, README, licence and package metadata now show © 2026 Imudaypamu with a link to the source on GitHub. No feature changes.

## 0.7.0
- **JSON and JSON Lines** open as a table: arrays of objects, API responses with a data array, and `.jsonl` / `.ndjson` files. Nested objects become `parent.child` columns
- **Quality** tab: a score out of 100 and a list of problems with fixes: empty and constant columns, duplicate keys and rows, stray text in number columns, `NULL`/`N/A` placeholders, extra spaces, mixed case, outliers, odd dates, personal data and awkward column names
- **Code** tab: PySpark `StructType`, Spark SQL `CREATE TABLE`, Athena/Glue `CREATE EXTERNAL TABLE`, Redshift `CREATE TABLE` + `COPY` and pandas dtypes, using exact Parquet types and structs for nested data. Copy it or open it in an editor
- **File info** for Parquet adds layout advice: small row groups, uncompressed columns, text without dictionary encoding, INT96 timestamps
- `.jsonl` and `.ndjson` opened with **Open as Table** now show as a JSON table. For JSON-lines logs use **Open as Log**; a file you last viewed as a log keeps opening as a log
- **Paste layout reads Informatica**: expression ports with `SUBSTR` (implied decimals from `/ 100`, joined `SUBSTR` pieces), PowerCenter mapping, mapplet and source XML exports, and the Designer column grid. Any spec sheet with a header row (`Field Name, Start, End, Decimals`) works too
- Sample files in `samples/`

## 0.6.0
- **Fixed-width files**: a layout editor where you set each column's name, start, length and implied decimals by hand, with a ruler that shows the columns over the first lines of the file (click to split or join), checks for overlaps and unassigned text, and a **record length** for files with no line breaks
- Detect columns automatically, give just the lengths, paste a layout from a spreadsheet, or paste a **COBOL copybook**. Copy the layout out as text
- Skip header and trailer lines, trim spaces, and implied decimals (`0012345` with 2 decimals is `123.45`)
- **Text encoding** choice, including **EBCDIC** code pages for mainframe files
- New **Open as Fixed Width** command

## 0.5.0
- **Log mode**: open any log (Open as Log, or switch a file from Table to Log) and see errors, warnings and info highlighted, with colored rows, level badges, level filter chips with counts, and F8 to jump to the next error
- Understands Informatica PowerCenter and IDMC session logs, BDM / Data Integration Service logs, Spark and Hadoop logs, Python logging, JSON lines, syslog and common Java formats. The format is detected automatically
- PowerCenter session logs carry no severity, so levels are guessed from the message (a guess is shown with a dashed badge, and you can add your own level rules)
- **Insights** tab: where to look first, plain-English hints for known problems (Oracle and SQL Server errors, Informatica writer and database errors, Spark memory and executor failures, Python tracebacks), Informatica session and row counts, Spark facts, and the longest pauses
- **Patterns** tab: groups repeated messages so a noisy log boils down to a few lines
- Timeline of entries with errors in red, click to jump, shift+click to keep a time range
- Context lines around matches, a Gap column for slow steps, formatted stack traces and Informatica code meanings in the details pane
- Large logs show the **end** of the file. Reload and Follow keep up with a growing log
- Parquet: a damaged file whose internal lengths point past the data no longer makes the reader spin for seconds. 600 corrupted test files now read in 1.7 s in total. Huge pages are also decoded only as far as needed

## 0.4.1
- Parquet: a damaged or unusual file can no longer freeze VS Code. The reader now stops with a clear error instead of looping, and limits memory use
- Parquet: opening a huge file is much faster, because only the rows you need are decoded, even when the file is one giant row group
- Parquet: an incomplete `.parquet` file (an interrupted download or copy) now says so, instead of showing raw bytes
- When a Parquet file will not read, the error screen has a **Copy diagnostics** button that copies the file's structure (column names, types, compression) with none of the data
- Very wide Parquet files are capped by cell count so VS Code does not run out of memory

## 0.4.0
- Columns tab: choose which columns to show, reorder them, pin them while scrolling sideways, set a type, and mask sensitive ones
- Filter tab: stack conditions (all or any), plus match case and regular-expression toggles on the filter box
- Sort by several columns (shift+click a header)
- Select a block of cells (shift+click or shift+arrows) and copy or mark it
- Row details pane (Enter) shows the whole row, with JSON pretty-printed
- Profile tab: counts, empty values, average, median, histogram and most common values (click one to filter)
- Export to CSV, TSV, JSON, JSON Lines or Markdown, with spreadsheet-formula protection
- Right-click menus on headers and cells, Go to row (Ctrl+G), Reset view
- New rules: "is duplicated" and "is unique"
- Thousands separators for numbers
- Safety: large files are cut at a line break, over-limit Parquet files are refused, unsafe regular expressions are refused, exports never overwrite the original file, and the viewer works in restricted workspaces

## 0.3.1
- Fixed rows drawing on top of each other inside VS Code
- Long values show in full on hover

## 0.3.0
- Parquet files open as typed tables, with a File info tab
- Header rows (0 to 4) and skipped lines at the top

## 0.2.0
- Color themes, rainbow columns, heat map and data bars
- Mark cells, rows and columns, and highlight rules
- Custom delimiters and manual fixed-width columns

## 0.1.0
- First release: CSV, TSV, pipe, semicolon and fixed-width tables
