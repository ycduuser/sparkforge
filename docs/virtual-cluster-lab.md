# Virtual Cluster Lab

The lab lets you feel what a big cluster does to **your** Spark work while running only on your laptop. It runs a
**real** Spark job locally, reads every task's real measurements from Spark's monitoring API, and replays those tasks on
a **virtual** cluster you design. Nothing extra is allocated on your machine: the cluster exists only in the model.

<img src="images/virtual-cluster-lab-scaling.png" alt="Lab timeline and scaling curve" width="100%">

## Step by step

1. Start SparkForge and wait for the green cluster dot.
2. Click **Simulator** in the left rail.
3. **Step 1, workload.** Either
   - **Benchmark:** pick *Group-by aggregation*, *Shuffle join*, *Global sort* or *Window ranking*, set *Rows to process
     on this machine* (10M is a good start on 8 GB), press **Run on this machine** and wait for *PROFILE LOADED*; or
   - **From my notebooks:** pick any notebook command that ran Spark jobs.
4. **Step 2, design the cluster.** Click a preset (*This machine, Small, Medium, Large, Huge*) or drag the sliders:
   workers, cores per worker, memory per worker, network, disk, core speed.
5. Set **Data scale** (e.g. 100×) to pretend the input is bigger, and **Shuffle partitions** (*2× total cores* is usually best).
6. Read the four cards: measured time on your machine, your machine at that data scale, the virtual cluster, and the speed-up.
7. Press **▶ Play** under *Live replay* to watch tasks spread across the workers in waves (drag the slider to scrub).
8. Read **Insights**, the per-core **Timeline**, the **Scaling** curve and the **Stages** table.
9. Change one thing at a time and compare. Everything updates instantly; only step 3 runs Spark.

## Experiments worth trying

- **This machine → Medium → Huge at 1× data:** a small job barely speeds up: too few tasks, plus fixed driver time.
- **The same at 100× data:** now the big cluster wins by a lot.
- **Huge with *Same as local run* partitions:** most cores sit idle. Switch to *2× total cores* and the time drops.
- **4 GB per worker with 16 cores at 100× data:** spill appears in the time split.

## How the estimate is made

| Step | What happens |
|---|---|
| Measure | Every successful task of the chosen command: executor run time, CPU time, deserialization, GC, shuffle read/write bytes and fetch wait, input bytes, peak execution memory and spill, from Spark's REST API |
| Scale | Scan stages get *data scale* × more tasks of the same size; shuffle stages split *data scale* × more data over the chosen number of partitions, cycling through the measured tasks so the job's skew is preserved |
| Per task | CPU time ÷ core speed, plus measured I/O and other time, plus network time for the remote share of shuffle data (`(workers−1)/workers` at the per-core share of bandwidth), plus spill time when a task needs more than its share of execution memory (`(memory − 300 MB) × 0.6 ÷ cores`), plus task overhead |
| Schedule | An event-driven scheduler places tasks on the first free core, stage by stage (FIFO, like Spark). Shuffle stages wait for the stages that feed them; jobs run in order |
| Calibrate | The same model replayed on "this machine" is compared with the measured wall time. Fixed driver time (planning, collecting results) is added to every estimate, or estimates are scaled if the model overshoots |

Not modelled: executor start-up, cloud storage throughput, data locality and noisy neighbours. Treat results as a
well-informed estimate, not a promise.
