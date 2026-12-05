import { describe, it, expect } from "vitest";
import { parseTwb, decode, matches } from "../src/twb";

const TWB = `<?xml version='1.0' encoding='utf-8' ?>
<workbook version='18.1'>
  <datasources>
    <datasource hasconnection='false' inline='true' name='Parameters' version='18.1'>
      <aliases enabled='yes' />
      <column caption='Hedef oran' datatype='real' name='[Parameter 1]' param-domain-type='range' role='measure' type='quantitative' value='0.8'>
        <calculation class='tableau' formula='0.8' />
      </column>
    </datasource>
    <datasource caption='ÇBEA verisi' inline='true' name='federated.0abc' version='18.1'>
      <connection class='federated'>
        <named-connections>
          <named-connection caption='db' name='clickhouse.1'>
            <connection class='clickhouse' dbname='hr' server='x' />
          </named-connection>
        </named-connections>
        <relation connection='clickhouse.1' name='cbea_long' table='[hr].[cbea_long]' type='table' />
      </connection>
      <column datatype='integer' name='[Number of Records]' role='measure' type='quantitative' user:auto-column='numrec'>
        <calculation class='tableau' formula='1' />
      </column>
      <column caption='Katılım oranı' datatype='real' name='[Calculation_111]' role='measure' type='quantitative'>
        <calculation class='tableau' formula='SUM([Katıldı]) / SUM([Number of Records])' />
      </column>
      <column caption='Hedefte mi' datatype='boolean' name='[Calculation_222]' role='dimension' type='nominal'>
        <calculation class='tableau' formula='IF [Calculation_111] &gt;= [Parameters].[Parameter 1] THEN &quot;Evet&quot;&#13;&#10;ELSE &apos;Hayır&apos; END' />
      </column>
      <column caption='Bölge grubu' datatype='string' name='[Bölge (group)]' role='dimension' type='nominal'>
        <calculation class='categorical-bin' column='[Bölge]' new-bin='true' />
      </column>
      <column datatype='string' name='[Bölge]' role='dimension' type='nominal' />
    </datasource>
  </datasources>
  <worksheets>
    <worksheet name='Katılım'>
      <table><view><datasources><datasource caption='ÇBEA verisi' name='federated.0abc' /></datasources>
        <datasource-dependencies datasource='federated.0abc'>
          <column caption='Katılım oranı' datatype='real' name='[Calculation_111]' role='measure' type='quantitative'>
            <calculation class='tableau' formula='SUM([Katıldı]) / SUM([Number of Records])' />
          </column>
        </datasource-dependencies>
      </view></table>
    </worksheet>
    <worksheet name='Trend' />
  </worksheets>
  <dashboards>
    <dashboard name='Genel bakış'>
      <zones>
        <zone h='100000' id='4' type-v2='layout-basic' w='100000'>
          <zone h='50000' id='1' name='Katılım' w='100000' />
          <zone h='50000' id='2' name='Trend' w='100000' />
          <zone id='3' name='Katılım' param='[federated.0abc].[none:Bölge:nk]' type-v2='filter' />
        </zone>
      </zones>
    </dashboard>
    <dashboard name='Hikâye' type='storyboard' />
  </dashboards>
</workbook>`;

describe("twb outline", () => {
  const o = parseTwb(TWB);

  it("lists the workbook's data sources, not the copies inside worksheets", () => {
    expect(o.sources).toHaveLength(1);
    expect(o.sources[0]).toMatchObject({ caption: "ÇBEA verisi", connection: "clickhouse", table: "cbea_long", calcs: 2 });
  });

  it("finds calculated fields with readable formulas", () => {
    expect(o.calcs.map((c) => c.caption)).toEqual(["Katılım oranı", "Hedefte mi"]);
    const c = o.calcs[1];
    expect(c.formula).toBe(`IF [Katılım oranı] >= [Parameters].[Hedef oran] THEN "Evet"\nELSE 'Hayır' END`);
    expect(c.raw).toContain("[Calculation_111]");
    expect(c.source).toBe("ÇBEA verisi");
    // The offset points at the <column> element.
    expect(TWB.slice(c.at, c.at + 30)).toMatch(/^<column caption='Hedefte mi'/);
    expect(TWB.slice(c.end - 2, c.end)).toBe("'>");
  });

  it("finds parameters, worksheets and dashboards", () => {
    expect(o.params).toEqual([expect.objectContaining({ caption: "Hedef oran", datatype: "real", value: "0.8", domain: "range" })]);
    expect(o.sheets.map((s) => s.name)).toEqual(["Katılım", "Trend"]);
    expect(o.boards).toEqual([
      expect.objectContaining({ name: "Genel bakış", story: false, sheets: ["Katılım", "Trend"] }),
      expect.objectContaining({ name: "Hikâye", story: true, sheets: [] }),
    ]);
  });

  it("reads a .tds, whose root is the data source", () => {
    const tds = `<?xml version='1.0'?><datasource caption='Satış' name='sales'><connection class='excel-direct' filename='a.xlsx' /><column caption='Kâr' datatype='real' name='[Calculation_9]'><calculation class='tableau' formula='[Gelir]-[Gider]' /></column></datasource>`;
    const t = parseTwb(tds, true);
    expect(t.sources[0]).toMatchObject({ caption: "Satış", connection: "excel-direct", calcs: 1 });
    expect(t.calcs[0].formula).toBe("[Gelir]-[Gider]");
  });

  it("copes with '>' inside attribute values and with no datasources at all", () => {
    const x = `<workbook><datasources><datasource name='d'><column caption='Big' name='[c]'><calculation class='tableau' formula='[a] > 1' /></column></datasource></datasources></workbook>`;
    expect(parseTwb(x).calcs[0].formula).toBe("[a] > 1");
    expect(parseTwb("<workbook><worksheets><worksheet name='A'/></worksheets></workbook>").sheets).toHaveLength(1);
  });

  it("decodes entities and searches in Turkish and English", () => {
    expect(decode("a &amp;&lt; &#x131; &#10;")).toBe("a &< ı \n");
    expect(matches("KATILIM ORANI", "katılım")).toBe(true);
    expect(matches("Işık", "ışık")).toBe(true);
    expect(matches("Profit", "PROF")).toBe(true);
    expect(matches("Profit", "loss")).toBe(false);
  });

  it("is fast on a large workbook", () => {
    const one = TWB.slice(TWB.indexOf("<column caption='Katılım"), TWB.indexOf("<column caption='Bölge grubu"));
    const big = TWB.replace("<column datatype='string' name='[Bölge]'", one.repeat(60000) + "<column datatype='string' name='[Bölge]'");
    const t0 = performance.now();
    const r = parseTwb(big);
    const ms = performance.now() - t0;
    expect(r.calcs.length).toBe(120002);
    expect(big.length).toBeGreaterThan(20_000_000);
    expect(ms).toBeLessThan(3000);
  });
});
