# Flat Table Viewer

© 2026 Imudaypamu · Source: [github.com/Imudaypamu/FlatView](https://github.com/Imudaypamu/FlatView)

Read CSV, TSV, pipe, custom-delimited, **fixed-width**, **Parquet**, **JSON**, **JSON Lines** and **log** files as a colorful table inside VS Code. A **Quality** tab scores the data and points at problems, and a **Code** tab writes the schema for PySpark, Spark SQL, Athena, Redshift or pandas. Log mode highlights errors, warnings and info and understands Informatica PowerCenter, IDMC and BDM logs plus PySpark and Python logs.

## Open a file
Right-click a file and choose **Open as Table**, or click the table icon in the editor title bar.

## Fixed-width (fixed-length) files
Right-click a file and choose **Open as Fixed Width**, or open it and pick **Fixed width (layout you edit)** under **Source**. You get a layout editor above the table:

- **Detect columns** guesses the columns from the gaps between them. That works when columns are separated by spaces. When they touch, as in many mainframe and bank files, set the layout yourself
- **The ruler** shows the first lines of the file with a character count and each column in its own color. Click between two characters to start a column there, or click the first character of a column to join it to the one before
- **The column table** lets you type each column's **name, start, length and implied decimals**. End is worked out for you, and the table, ruler and result update as you type
- **Paste layout** reads a layout from a spreadsheet or a spec: `name, length` (columns follow each other), `name, start, length`, `name, 1-10`, or `name, start, end`. A third number is the implied decimals. A **COBOL copybook** is understood too, from its `PIC` clauses (`PIC 9(6)V99` becomes 8 characters with 2 implied decimals, `OCCURS` repeats a field, `REDEFINES` overlays are skipped, and packed or binary fields keep their byte length so the rest still lines up)
- **Informatica**: paste the expression ports that cut the record up (`O_CUST_ID = LTRIM(RTRIM(SUBSTR(IN_REC, 1, 10)))`) and the columns come from the `SUBSTR` start and length. `TO_DECIMAL(SUBSTR(...)) / 100` becomes 2 implied decimals, and several `SUBSTR` calls in one port (a date built from pieces) become one column. A **PowerCenter XML export** of a mapping, mapplet or source works too: the flat-file source definition's physical offsets and lengths are used, or the Expression's `SUBSTR` ports, or a fixed-width target's precisions. So does the **column grid copied from the Designer** (Physical Offset and Physical Length), or any spec sheet with a header row such as `Field Name, Start, End, Decimals`
- **Or give just the lengths**, for example `8, 20, 14, 2, 8, 11`, and the columns are laid out one after another
- **Copy layout** copies the layout as text, so you can keep it or paste it into another file
- **Record length** is for files with **no line breaks**: set it, and the file is cut into records of that many characters
- **Skip lines at the top**, **Skip last lines** (a trailer), **Header rows** and **Trim spaces** are all there
- **Implied decimals**: with 2 decimals, `0012345` is shown as `123.45`
- **Checks** under the editor warn about overlapping columns, text that belongs to no column, a column that starts past the end of every line, and lines of different lengths
- **Text encoding**: choose **EBCDIC** (US/Canada cp037, International cp500, cp1140 or German cp273) for mainframe files. Every byte is one character, so positions count exactly as in the file

Your layout and encoding are remembered for each file.

## Log files
Open a log with **Open as Log** (right-click it in the Explorer or use the button in the title bar), or switch any open file between **Table** and **Log** with the box next to the filter. To make `.log` files open this way every time: right-click one, choose **Open With...**, then **Configure default editor**, then **Log File Viewer**.

- **Errors, warnings and info stand out.** Rows are tinted, each has a level badge, and a stripe marks the gutter. Chips at the top show how many of each level there are. Click one to hide or show that level, shift+click to show only that level
- **F8** jumps to the next error, **Shift+F8** to the previous one, **Alt+F8** to the next warning or error. Ctrl+Home and Ctrl+End go to the first and last entry
- **Timeline** of the log, with errors in red and warnings in amber. Click a bar to jump there, shift+click a second bar to keep only that stretch of time
- **Context**: when you filter or search, also show the entries around each match, dimmed
- **Row details** shows the whole entry. Stack traces are formatted, Informatica message codes get a plain-English meaning, and known problems get a hint
- Stack traces and other continuation lines stay with their entry, so one event is one row. Progress bars collapse to their last state
- A **Gap (s)** column measures the time since the previous timestamp, so slow steps stand out. Turn on the Heat map in Colors to see them at a glance

**Insights** tab:
- Where to look first (first error, last error, first warning, how it ended)
- **Known problems** with a hint, for example Oracle errors (ORA-00001, ORA-12154 and more), SQL Server login and truncation errors, Informatica writer and database errors (WRT_8001, WRT_8068, WRT_8229, CMN_1022), rejected rows, Spark memory and executor failures (YARN memory limits, heap space, lost executors, shuffle fetch failures), PySpark Python worker problems and missing modules
- **Informatica run summary**: session, mapping, workflow, folder and Integration Service names, rows read per source, and output, applied and rejected rows per target
- **Spark summary**: version, application name and id, lost tasks and executors, slowest jobs
- **Python**: how many tracebacks, and the file, line and function where the last one ended
- Exceptions and error types, with a click to filter to each
- The longest pauses between timestamps
- **Level rules**: if a guessed level is wrong, tell it what text means what (for example "Rejected" is a WARN)

**Patterns** tab: groups messages that differ only in numbers, names in brackets, paths or ids, so a noisy log shrinks to a few lines. Show only warnings and errors, or everything, and click to filter to a pattern.

**Formats understood** (detected automatically, or choose one in Insights):

| Format | Looks like |
| --- | --- |
| Informatica PowerCenter and IDMC session log | `DIRECTOR> TM_6014 Initializing session [...]` and `READER_1_1_1> CODE [2024-03-12 02:00:03.235] [INFO] ...` |
| Informatica BDM and Data Integration Service log | `2015-02-20 12:49:24 <DTMLoggerThread_2> INFO: READER_1_1_1, BLKR_16019, ...` and `2022-03-03 12:28:05,409 IST <thread> INFO: [CODE] ...` |
| Spark and Hadoop (log4j) | `24/05/14 09:01:10 INFO SparkContext: ...` |
| Python logging, logback, log4j2 and most timestamped logs | `2024-05-14 09:00:00,102 - etl.main - INFO - ...` |
| JSON lines | `{"level":"ERROR","message":"..."}` |
| Syslog and plain text | `Mar  5 10:00:00 host prog[1]: ...` |

**A PowerCenter session log file has no severity at all**, so its levels are guessed from the message text (for example "Error connecting to database" is an error, and "completed with [0] row transformation errors" is not). A guessed level has a dashed badge and says so in the details. Your own level rules override the guess.

Large logs show the **end** of the file, because that is where the newest lines are. **Reload** reads the file again, and **Follow** keeps the newest entry in view while the file grows.

## Parquet files
Open any `.parquet`, `.parq` or `.pq` file and it shows as a table straight away. No setup, no other tools needed.
- Columns keep their real types: numbers, dates, timestamps, decimals, booleans and strings
- Lists show as JSON arrays and structs become `parent.child` columns
- **File info** tab: row count, row groups, who wrote the file, and every column's type, compression and encoding
- Handles SNAPPY, GZIP, BROTLI, LZ4 and ZSTD compression. ZSTD needs a recent VS Code (Node 22.15 or newer)
- Loads the first 500,000 rows by default. Change it with `flatTable.parquetMaxRows`
- If one column can't be decoded, the rest of the table still loads and File info says which column failed
- Damaged, truncated or unusual files fail with a clear message, never a freeze. **Copy diagnostics** on that screen copies the file's structure (no data) so a problem can be reported
- Only the rows you need are decoded, so very large files open quickly

## Choose your columns
Open the **Columns** tab (or right-click a column header):
- Tick or untick columns to show or hide them, with **Show all**, **Hide all**, **Invert** and a search box for wide files
- Move columns left and right with the arrows
- **Pin** a column to keep it in view while you scroll sideways
- Set a column's **type** (Text, Number, Date, Yes/No). Handy when an ID column is read as a number
- **Mask** a column to hide its values everywhere, including copy and export. Good for screen sharing

Your choices are remembered for each file. **Reset view** brings everything back.

## Filter, sort and find
- The filter box has **Aa** (match case) and **.\*** (regular expression) toggles. It searches the columns that are shown, never masked ones
- **Filter** tab: stack conditions such as `amount is greater than 1000` and combine them with "all must match" or "any can match". Conditions include contains, equals, starts or ends with, greater or less than, regex, empty, **is duplicated** and **is unique**
- **Sort by several columns**: click a header, then shift+click more headers. Right-click a header for more options
- **Go to row** (Ctrl+G) jumps to a row number

## JSON and JSON Lines
Open a `.jsonl` or `.ndjson` file with **Open as Table**, or right-click a `.json` file and choose **Open as Table**.
- An array of objects, an API response that wraps one (`{"data": [...]}`) and one object per line all work
- Nested objects become **parent.child** columns, arrays show as JSON text, and keys that only some records have still get a column
- Lines that are not valid JSON are skipped and counted in **File info**

## Data quality
The **Quality** tab checks every column and gives the file a score out of 100:
- Columns that are always empty, mostly empty or the same in every row
- **Duplicate values in key columns** (`id`, `customer_id`, `uuid`...) and duplicate rows
- Number columns with stray text that would turn into NULL when cast in Spark, Athena or Redshift
- Placeholders such as `NULL`, `N/A`, `None` or `-` stored as text instead of empty
- Values with spaces around them, the same value in different case (`US`, `us`), numeric outliers and negative amounts
- Dates in the future (`9999-12-31`) or before 1900
- Columns that look like **email addresses, phone, card or social security numbers**, with a nudge to mask them
- Column names that need quoting or differ only by case
- Parquet layout: small row groups, uncompressed columns, text without dictionary encoding and INT96 timestamps (also listed under **File info**)

Each problem says why it matters and how to fix it. Click a column problem to open that column's profile. Masked columns are checked without showing their values.

## Code
The **Code** tab turns the file's columns into ready-to-run code. Set a table name and S3 location, then copy it or open it in an editor:
- **PySpark** `StructType` schema plus the matching `spark.read` call
- **Spark SQL / Databricks** `CREATE TABLE ... USING parquet|csv|json`
- **Athena / Glue** `CREATE EXTERNAL TABLE` with the right SerDe (Parquet, OpenCSV with your delimiter and header, or JSON)
- **Redshift** `CREATE TABLE` (VARCHAR sizes from the data) plus a `COPY` command
- **pandas** dtypes and the matching `read_csv`, `read_parquet` or `read_json` call

Parquet columns use the exact types from the file (decimals, timestamps, lists). Nested JSON and Parquet columns become structs, and names with spaces or capitals are made safe (`Order ID` becomes `order_id`).

## Look closer
- **Row details** (press Enter, or double-click a cell) shows the whole row beside the table, with JSON pretty-printed. Copy it as JSON
- Select a **block of cells** with shift+click or shift+arrows, then copy it (Ctrl+C) or mark it. Ctrl+A selects everything
- **Profile** tab: for any column, see how many values are filled or empty, the average, median and total, a histogram, and the most common values. Click a common value to filter to it
- Right-click a cell to copy it or to keep or hide rows with that value

## Export
**Export** tab: CSV, TSV, JSON, JSON Lines or Markdown table, for the rows and columns you see or for everything. Copy to the clipboard, or save a new file (you choose where). Text that starts with `=`, `+`, `-` or `@` gets an apostrophe in CSV and TSV, so spreadsheets will not run it as a formula.

## Safe by design
- **Read-only.** Your file is never changed. Saving an export always asks where to put it and refuses to overwrite the original
- Works in restricted workspaces and never uses the network
- Big text files are cut at a line break once they pass `flatTable.maxTextFileMB` (100 by default), and the status bar says so. Parquet files over `flatTable.maxParquetFileMB` (500) are refused with a message
- Regular expressions that could hang the editor (such as `(a+)+`) are refused with a reason
- Masked columns stay hidden in the table, search, copy, row details and export

## Header rows and skipped lines
In **Source**:
- **Header rows**: None, 1, 2, 3 or 4. Two or more header rows stack in the header (for example `Sales / Q1`). Empty cells in the upper rows repeat the group name to their left, which you can turn off
- **Skip lines at the top**: ignore titles or notes above the real header

## Toolbar
**Source**: choose how the file is split into columns
- Auto-detect, comma, tab, pipe, semicolon, space
- **Custom text**: type any delimiter, even several characters (`~`, `||`, `^`, `;;`). Use `\t` for a tab and `\s` for a space
- **Fixed width (my columns)**: type where each column starts, for example `0, 10, 25, 40`
- Quote character (change it or clear it), merge repeated delimiters, header rows, skipped lines

**Colors**: themes (Ocean, Forest, Sunset, Berry, Grape), Rainbow columns, data bars or heat map for numbers, and color by type (negatives red, yes/no green and red)

**Mark**: paint your own colors
1. Choose Cells, Rows or Columns
2. Pick a color (or any custom color)
3. Click cells, row numbers or column headers. Click a marked item again to remove it
- **Erase** removes marks, **Select** stops marking (Esc also stops)
- **Mark cells matching the filter** colors every cell that contains the text in the filter box
- Marks, rules and your display choices are remembered per file

**Rules**: highlight data automatically, for example "amount is greater than 1000" colors the cell or the whole row. Conditions: contains, equals, does not equal, starts with, ends with, greater/less than, regex, empty, not empty

## Also
- Sticky header, row numbers, resizable columns (double-click an edge to fit)
- Click a header to sort, filter box searches every column
- Click a cell and press Ctrl/Cmd+C to copy it, arrow keys move around
- Handles quoted fields, line breaks inside cells, BOMs and UTF-16, and reloads when the file changes
- Only visible rows are drawn, so large files stay smooth

## Run from source
Open this folder in VS Code and press **F5**.

## Build the .vsix
`./scripts/build-vsix.sh` or `python scripts/build-vsix.py` (no network needed), or `npx @vscode/vsce package`.

## Settings
`flatTable.firstRowIsHeader` (default true), `flatTable.rowHeight` (default 28), `flatTable.parquetMaxRows` (default 500000), `flatTable.maxTextFileMB` (default 100), `flatTable.maxParquetFileMB` (default 500)

## Tests
`npm test`

## License
[MIT](LICENSE.txt) · © 2026 Imudaypamu · Source: [github.com/Imudaypamu/FlatView](https://github.com/Imudaypamu/FlatView)
