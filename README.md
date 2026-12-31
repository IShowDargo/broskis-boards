# Leaderboard copies for Cross Country Broskis

Copies of the public leaderboards of [Cross Country Broskis](https://cross-country-broskis.web.app), so that the game does not have to read them whole from its database for every visitor.

- The copies are on the [`data`](../../tree/data) branch, one file per board. The branch keeps no history.
- The [Refresh](../../actions/workflows/refresh.yml) job updates them about every half hour, asking the database once for the runs posted since, on all boards together. Today's board is read whole every two hours. On Mondays it reads the boards whole, which drops runs that were removed. Runs and players that the owner took off are left out.
- To refresh by hand, open the job, choose **Run workflow**, and tick **whole** after removing a run from the database.
- The job uses no keys. It reads what every visitor can.

`publish.mjs` is a copy of `tools/boards/publish.mjs` in the game's own repository. Change it there first.
